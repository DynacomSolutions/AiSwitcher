import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import {
  buildSystemoneState,
  COMPACTION_DEFAULT_CHOICE_HOOK_BIN,
  COMPACTION_DEFAULT_PRESERVE_RECENT,
  COMPACTION_DEFAULT_SYSTEMONE_MODEL,
  COMPACTION_DEFAULT_SYSTEMONE_URL,
  COMPACTION_DEFAULT_TARGET_TOKENS,
  COMPACTION_DEFAULT_TRIGGER_TOKENS,
  COMPACTION_JEV_INPUT_BUDGET_TOKENS,
  COMPACTION_SYSTEMONE_MAX_QUESTIONS_PER_BATCH,
  compactionConfigFromEnv,
  detectCompactionRole,
  detectPayloadFormat,
  estimatePayloadTokens,
  estimateTextTokens,
  estimateValueTokens,
  extractSystemoneScores,
  GatewayCompactor,
  groupAtomicTurns,
  modelFamilyOf,
  resolveCompactionPolicy,
  validateCompactedPayload,
  type CompactionConfig,
  type SystemoneRequestPayload,
  type SystemoneStateUnit,
} from "../../src/gateway/compaction.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { ApiStyle, GatewayApp, GatewayProvider } from "../../src/gateway/types.ts";

const NOW = new Date("2026-12-16T05:00:00.000Z");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeLongText(seed: string, repeats: number): string {
  return `${seed} `.repeat(repeats).trim();
}

function makeConfig(overrides: Partial<CompactionConfig> = {}): CompactionConfig {
  return {
    enabled: true,
    triggerTokens: 600,
    targetTokens: 300,
    preserveRecentMessages: 4,
    choiceHookBin: "/nonexistent/choice-hook",
    choiceHookTimeoutMs: 2_000,
    systemoneUrl: "http://systemone.test/v1/systemone",
    systemoneUrlExplicit: true,
    systemoneApiKey: "SYNTHETIC_FIXTURE-subq-key",
    systemoneModel: "subq-snap-latest",
    jevModel: "jev",
    systemoneTimeoutMs: 2_000,
    ...overrides,
  };
}

function assertSystemoneRequest(rawBody: string): SystemoneRequestPayload {
  const parsed = JSON.parse(rawBody) as Record<string, unknown>;
  expect(typeof parsed.model).toBe("string");
  expect((parsed.model as string).length).toBeGreaterThan(0);
  // Must NOT send OpenAI Responses text-generation fields to /v1/systemone.
  expect(parsed.input).toBeUndefined();
  expect(parsed.max_output_tokens).toBeUndefined();
  expect(parsed.stream).toBeUndefined();

  const state = parsed.state as { recent_context?: unknown; units?: unknown };
  expect(state).toBeDefined();
  expect(typeof state.recent_context).toBe("string");
  expect(Array.isArray(state.units)).toBe(true);
  const units = state.units as SystemoneStateUnit[];
  expect(units.length).toBeGreaterThan(0);
  const unitIds = new Set<string>();
  for (let i = 0; i < units.length; i++) {
    const u = units[i]!;
    expect(u.id).toBe(`u${i}`);
    expect(typeof u.role).toBe("string");
    expect(u.role.length).toBeGreaterThan(0);
    expect(typeof u.preview).toBe("string");
    expect(u.preview.length).toBeGreaterThan(0);
    unitIds.add(u.id);
  }

  const questions = parsed.questions as Record<string, { type?: unknown; instructions?: unknown }>;
  expect(questions).toBeDefined();
  const qKeys = Object.keys(questions);
  expect(qKeys.length).toBeGreaterThan(0);
  expect(qKeys.length).toBeLessThanOrEqual(COMPACTION_SYSTEMONE_MAX_QUESTIONS_PER_BATCH);
  for (const qid of qKeys) {
    expect(unitIds.has(qid)).toBe(true);
    expect(questions[qid]!.type).toBe("noul");
    expect(typeof questions[qid]!.instructions).toBe("string");
    expect((questions[qid]!.instructions as string).length).toBeGreaterThan(0);
  }
  return parsed as unknown as SystemoneRequestPayload;
}

function mockSystemoneFetch(
  scoreFor: (qid: string, unit: SystemoneStateUnit, req: SystemoneRequestPayload) => number = () => 0.15,
  seen?: SystemoneRequestPayload[],
  responseModel = "subq-snap-1.2",
): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const req = assertSystemoneRequest(String(init?.body ?? ""));
    seen?.push(req);
    const byId = new Map(req.state.units.map((u) => [u.id, u]));
    const answers: Record<string, { noul: number }> = {};
    for (const qid of Object.keys(req.questions)) {
      const unit = byId.get(qid)!;
      answers[qid] = { noul: scoreFor(qid, unit, req) };
    }
    return new Response(JSON.stringify({ model: responseModel, answers }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

describe("compaction config and gating", () => {
  test("defaults are safe (disabled) with expected thresholds", () => {
    const cfg = compactionConfigFromEnv({});
    expect(cfg.enabled).toBe(false);
    expect(cfg.triggerTokens).toBe(COMPACTION_DEFAULT_TRIGGER_TOKENS);
    expect(cfg.targetTokens).toBe(COMPACTION_DEFAULT_TARGET_TOKENS);
    expect(cfg.preserveRecentMessages).toBe(COMPACTION_DEFAULT_PRESERVE_RECENT);
    expect(cfg.choiceHookBin).toBe(COMPACTION_DEFAULT_CHOICE_HOOK_BIN);
    expect(cfg.systemoneUrl).toBe(COMPACTION_DEFAULT_SYSTEMONE_URL);
    expect(cfg.systemoneModel).toBe(COMPACTION_DEFAULT_SYSTEMONE_MODEL);
    expect(resolveCompactionPolicy(cfg, "agents-claude", "claude")).toBeUndefined();
  });

  test("global toggle, per-app allowlist, exclusion, provider filter and overrides", () => {
    const canary = compactionConfigFromEnv({
      AIS_GATEWAY_COMPACTION_APPS: "agents-claude, agents-codex",
      AIS_GATEWAY_COMPACTION_TRIGGER_TOKENS: "180000",
      AIS_GATEWAY_COMPACTION_TARGET_TOKENS: "100000",
      AIS_GATEWAY_COMPACTION_PRESERVE_RECENT: "8",
    });
    expect(canary.enabled).toBe(true);
    expect(resolveCompactionPolicy(canary, "agents-claude", "claude")).toEqual({
      triggerTokens: 180_000,
      targetTokens: 100_000,
      preserveRecentMessages: 8,
    });
    expect(resolveCompactionPolicy(canary, "t3-claude-a", "claude")).toBeUndefined();

    // Explicit kill switch overrides app allowlist.
    const killed = compactionConfigFromEnv({
      AIS_GATEWAY_COMPACTION_ENABLED: "false",
      AIS_GATEWAY_COMPACTION_APPS: "agents-claude",
    });
    expect(resolveCompactionPolicy(killed, "agents-claude", "claude")).toBeUndefined();

    const scoped = compactionConfigFromEnv({
      AIS_GATEWAY_COMPACTION_ENABLED: "true",
      AIS_GATEWAY_COMPACTION_PROVIDERS: "claude,codex",
      AIS_GATEWAY_COMPACTION_EXCLUDE_APPS: "agents-codex",
      AIS_GATEWAY_COMPACTION_APP_OVERRIDES: JSON.stringify({
        "agents-gemini": { enabled: true, triggerTokens: 150_000, targetTokens: 90_000, preserveRecentMessages: 4 },
        "agents-claude": { triggerTokens: 220_000 },
      }),
    });
    expect(resolveCompactionPolicy(scoped, "agents-claude", "claude")).toEqual({
      triggerTokens: 220_000,
      targetTokens: 120_000,
      preserveRecentMessages: 6,
    });
    expect(resolveCompactionPolicy(scoped, "agents-codex", "codex")).toBeUndefined();
    expect(resolveCompactionPolicy(scoped, "agents-gemini", "gemini")).toEqual({
      triggerTokens: 150_000,
      targetTokens: 90_000,
      preserveRecentMessages: 4,
    });
    expect(resolveCompactionPolicy(scoped, "agents-grok", "grok")).toBeUndefined();
  });
});

describe("estimator, format detection, role and model family", () => {
  test("tokenizer-free estimator handles prose, code, non-ASCII and base64 media", () => {
    const prose = estimateTextTokens("The quick brown fox jumps over the lazy dog.");
    expect(prose).toBeGreaterThanOrEqual(8);
    expect(prose).toBeLessThanOrEqual(20);

    const code = estimateTextTokens("const fn = (a: number, b: number): number => { return (a + b) * 2; };");
    expect(code).toBeGreaterThanOrEqual(15);

    const cjk = estimateTextTokens("这是一段测试文本用于验证非ASCII字符的估算");
    expect(cjk).toBeGreaterThanOrEqual(10);

    // A 200 KB base64 image data URI is bounded so one screenshot does not trigger false compaction.
    const hugeBase64 = `data:image/png;base64,${"A".repeat(200_000)}`;
    expect(estimateTextTokens(hugeBase64)).toBeLessThanOrEqual(2_000);
  });

  test("detectPayloadFormat distinguishes all five gateway wire formats", () => {
    expect(detectPayloadFormat({ messages: [] }, "anthropic", "/v1/messages")).toBe("anthropic-messages");
    expect(detectPayloadFormat({ messages: [] }, "openai", "/v1/chat/completions")).toBe("openai-chat");
    expect(detectPayloadFormat({ input: [] }, "openai", "/v1/responses")).toBe("openai-responses");
    expect(detectPayloadFormat({ contents: [] }, "gemini", "/v1beta/models/gemini-3-pro:generateContent")).toBe("gemini-contents");
    expect(detectPayloadFormat({ request: { contents: [] } }, "gemini", "/v1internal:generateContent")).toBe("gemini-codeassist");
    expect(detectPayloadFormat({ input: "plain string" }, "openai", "/v1/responses")).toBeUndefined();
  });

  test("role detection and model family labels remain bounded", () => {
    expect(detectCompactionRole(new Headers({ "x-ais-role": "subagent" }), "agents-claude", "s1", 10)).toBe("subagent");
    expect(detectCompactionRole(new Headers({ "x-claude-code-subagent": "1" }), "agents-claude", "s1", 10)).toBe("subagent");
    expect(detectCompactionRole(new Headers({ "x-ais-role": "one-shot" }), "agents-claude", "s1", 10)).toBe("one_shot");
    expect(detectCompactionRole(new Headers(), "agents-claude", undefined, 1)).toBe("one_shot");
    expect(detectCompactionRole(new Headers(), "agents-claude", "sess-1", 4)).toBe("main");

    expect(modelFamilyOf("claude-opus-4-5", "claude")).toBe("opus");
    expect(modelFamilyOf("claude-sonnet-4-5", "claude")).toBe("sonnet");
    expect(modelFamilyOf("gpt-5.3-codex", "codex")).toBe("gpt-5");
    expect(modelFamilyOf("gemini-3.1-pro-preview", "gemini")).toBe("gemini-3");
    expect(modelFamilyOf("grok-code-fast-1", "grok")).toBe("grok");
    expect(modelFamilyOf("kimi-k2.5", "kimi")).toBe("kimi");
    expect(modelFamilyOf("glm-5", "zai")).toBe("glm");
    expect(modelFamilyOf("unseen-custom-model-xyz", "opencode")).toBe("other");
  });

  test("extractSystemoneScores parses valid noul answers and rejects malformed or out-of-range responses", () => {
    const valid = extractSystemoneScores(
      { model: "subq-snap-1.2", answers: { u0: { noul: 0.85 }, u1: { noul: 0.12 }, u2: { noul: 0 }, u3: { noul: 1 } } },
      ["u0", "u1", "u2", "u3"],
    );
    expect(valid?.get("u0")).toBe(0.85);
    expect(valid?.get("u1")).toBe(0.12);
    expect(valid?.get("u2")).toBe(0);
    expect(valid?.get("u3")).toBe(1);

    // Reject missing requested unit, out-of-range scores, non-numbers, and legacy text-generation responses.
    expect(extractSystemoneScores({ answers: { u0: { noul: 0.5 } } }, ["u0", "u1"])).toBeUndefined();
    expect(extractSystemoneScores({ answers: { u0: { noul: 1.05 } } }, ["u0"])).toBeUndefined();
    expect(extractSystemoneScores({ answers: { u0: { noul: -0.01 } } }, ["u0"])).toBeUndefined();
    expect(extractSystemoneScores({ answers: { u0: { noul: Number.NaN } } }, ["u0"])).toBeUndefined();
    expect(extractSystemoneScores({ answers: { u0: { noul: "0.5" } } }, ["u0"])).toBeUndefined();
    expect(extractSystemoneScores({ output_text: "legacy summary" }, ["u0"])).toBeUndefined();
  });

  test("buildSystemoneState bounds large conversations within the endpoint token budget", () => {
    const olderItems = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: makeLongText(`massive older turn ${i} payload content`, 400),
    }));
    const recentItems = [
      { role: "user", content: makeLongText("recent user question", 300) },
      { role: "assistant", content: makeLongText("recent assistant answer", 300) },
    ];
    const olderGroups = groupAtomicTurns(olderItems, "anthropic-messages");
    const state = buildSystemoneState(olderGroups, recentItems, "anthropic-messages", COMPACTION_JEV_INPUT_BUDGET_TOKENS);
    expect(state.units).toHaveLength(40);
    expect(state.recent_context.length).toBeGreaterThan(0);
    expect(estimateValueTokens(state)).toBeLessThanOrEqual(COMPACTION_JEV_INPUT_BUDGET_TOKENS);
  });
});

describe("provider payload compaction and tool-call pairing preservation", () => {
  test("Anthropic Messages preserves system, tools, recent turns and atomic tool_use/tool_result pairs", async () => {
    const payload = {
      model: "claude-opus-4-5",
      system: [{ type: "text", text: "You are a strict coding assistant." }],
      tools: [{ name: "read_file", description: "Reads a file", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: makeLongText("older user request discussing architecture", 160) },
        { role: "assistant", content: makeLongText("older assistant explanation and code review", 160) },
        { role: "user", content: makeLongText("second older user follow up with stack trace", 160) },
        { role: "assistant", content: makeLongText("second older assistant analysis of logs", 160) },
        // Tool pair right at the preserveRecentMessages=3 boundary: must stay atomic!
        {
          role: "assistant",
          content: [
            { type: "text", text: "Inspecting file" },
            { type: "tool_use", id: "toolu_keep_1", name: "read_file", input: { path: "src/app.ts" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_keep_1", content: "file content here" }],
        },
        { role: "assistant", content: "I see the bug in src/app.ts." },
        { role: "user", content: "Please apply the fix now." },
      ],
    };

    const seen: SystemoneRequestPayload[] = [];
    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 500, targetTokens: 300, preserveRecentMessages: 3 }), {
      fetch: mockSystemoneFetch(() => 0.15, seen),
      binaryExists: () => false,
    });

    const res = await compactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(payload)),
      model: "claude-opus-4-5",
      sessionKey: "sess-anth",
    });

    expect(res.compacted).toBe(true);
    expect(res.engine).toBe("systemone-snap");
    expect(res.tokensFreed).toBeGreaterThan(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.state.units).toHaveLength(4);
    expect(seen[0]!.state.recent_context).toContain("Please apply the fix now.");

    const out = JSON.parse(decoder.decode(res.bytes)) as typeof payload;
    expect(out.system).toEqual(payload.system);
    expect(out.tools).toEqual(payload.tools);
    expect(out.messages[0]!.role).toBe("user");
    expect(String(out.messages[0]!.content)).toContain("[Earlier conversation compacted]");

    // Verify tool_use + tool_result stayed paired and were NOT split at the boundary.
    const serialized = JSON.stringify(out.messages);
    expect(serialized).toContain("toolu_keep_1");
    expect(validateCompactedPayload(payload, out, "anthropic-messages")).toEqual({ ok: true });
    // Recent 4 items (the atomic [tool_use, tool_result] pair + assistant + user) are preserved intact.
    expect(out.messages.slice(-4)).toEqual(payload.messages.slice(-4));
  });

  test("applies noul score tiers (>=0.70 keep, 0.35..0.70 abridge, <0.35 drop), preserves alternation and atomic tool groups", async () => {
    const payload = {
      model: "claude-opus-4-5",
      system: "Strict coding assistant.",
      tools: [{ name: "read_file", input_schema: { type: "object" } }],
      messages: [
        // u0: high score (0.90) -> kept verbatim
        { role: "user", content: "CRITICAL GOAL: keep src/gateway/compaction.ts schema aligned with /v1/systemone." },
        // u1: mid score (0.50) -> abridged safely
        { role: "assistant", content: makeLongText("mid-priority explanation of intermediate logs", 180) },
        // u2: low score (0.10) -> dropped
        { role: "user", content: makeLongText("low-priority noisy exploration output", 220) },
        // u3: mid-score atomic tool pair (0.55) -> must NOT mutate tool_use/tool_result
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_mid_1", name: "read_file", input: { path: "src/a.ts" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_mid_1", content: "const x = 1;" }],
        },
        // u4: low score (0.20) -> dropped (creates user->user adjacency across u3's tool_result and recent[0] if not bridged!)
        { role: "assistant", content: makeLongText("low-priority old summary chatter", 220) },
        // Recent 2 preserved
        { role: "user", content: "Now write the tests." },
        { role: "assistant", content: "Working on tests." },
      ],
    };

    const scoreMap: Record<string, number> = { u0: 0.9, u1: 0.5, u2: 0.1, u3: 0.55, u4: 0.2 };
    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 500, targetTokens: 600, preserveRecentMessages: 2 }), {
      fetch: mockSystemoneFetch((qid) => scoreMap[qid] ?? 0.1),
      binaryExists: () => false,
    });

    const res = await compactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(payload)),
      model: "claude-opus-4-5",
    });

    expect(res.compacted).toBe(true);
    const out = JSON.parse(decoder.decode(res.bytes)) as typeof payload;
    expect(validateCompactedPayload(payload, out, "anthropic-messages")).toEqual({ ok: true });
    // u0 kept verbatim
    expect(out.messages[0]).toEqual(payload.messages[0]);
    // u1 abridged (merged with u3's assistant tool_use block to preserve strict alternation)
    const msg1Json = JSON.stringify(out.messages[1]!.content);
    expect(msg1Json).toContain("...[abridged]...");
    expect(msg1Json).toContain("toolu_mid_1");
    expect(msg1Json.length).toBeLessThan(String(payload.messages[1]!.content).length);
    // u2 and u4 dropped
    const serialized = JSON.stringify(out.messages);
    expect(serialized).not.toContain("low-priority noisy exploration output");
    expect(serialized).not.toContain("low-priority old summary chatter");
    // u3 atomic tool_use/tool_result preserved intact
    expect(serialized).toContain("toolu_mid_1");
    // Strict alternation: no two adjacent messages share a role
    for (let i = 1; i < out.messages.length; i++) {
      expect(out.messages[i]!.role).not.toBe(out.messages[i - 1]!.role);
    }
    // Recent tail preserved intact
    expect(out.messages.slice(-2)).toEqual(payload.messages.slice(-2));
  });

  test("iteratively drops lowest-scored older groups until <= targetTokens even when all scores are high", async () => {
    const payload = {
      model: "claude-opus-4-5",
      messages: [
        { role: "user", content: makeLongText("high score turn zero keep me", 20) },
        { role: "assistant", content: makeLongText("lower high score turn one drop first", 120) },
        { role: "user", content: makeLongText("medium high score turn two drop second", 120) },
        { role: "assistant", content: makeLongText("highest score turn three keep me too", 20) },
        { role: "user", content: "recent user" },
        { role: "assistant", content: "recent assistant" },
      ],
    };

    // Every unit is >= 0.70, so initial pass keeps all 4, then targetTokens forces dropping u1 (0.72) and u2 (0.78).
    const scoreMap: Record<string, number> = { u0: 0.92, u1: 0.72, u2: 0.78, u3: 0.96 };
    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 500, targetTokens: 420, preserveRecentMessages: 2 }), {
      fetch: mockSystemoneFetch((qid) => scoreMap[qid] ?? 0.7),
      binaryExists: () => false,
    });

    const res = await compactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(payload)),
      model: "claude-opus-4-5",
    });

    expect(res.compacted).toBe(true);
    expect(res.tokensAfter!).toBeLessThanOrEqual(420);
    const out = JSON.parse(decoder.decode(res.bytes)) as typeof payload;
    expect(validateCompactedPayload(payload, out, "anthropic-messages")).toEqual({ ok: true });
    const serialized = JSON.stringify(out.messages);
    expect(serialized).toContain("high score turn zero keep me");
    expect(serialized).toContain("highest score turn three keep me too");
    expect(serialized).not.toContain("lower high score turn one drop first");
    expect(serialized).not.toContain("medium high score turn two drop second");
    expect(out.messages.slice(-2)).toEqual(payload.messages.slice(-2));
  });

  test("batches /v1/systemone questions when older groups exceed 64 units", async () => {
    const older = Array.from({ length: 70 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: makeLongText(`turn ${i} work log`, 20),
    }));
    const payload = {
      model: "claude-sonnet-4-5",
      messages: [
        ...older,
        { role: "user", content: "latest prompt" },
        { role: "assistant", content: "latest reply" },
      ],
    };
    const seen: SystemoneRequestPayload[] = [];
    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 500, targetTokens: 300, preserveRecentMessages: 2 }), {
      fetch: mockSystemoneFetch((qid) => (qid === "u69" ? 0.9 : 0.1), seen),
      binaryExists: () => false,
    });

    const res = await compactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(payload)),
      model: "claude-sonnet-4-5",
    });

    expect(res.compacted).toBe(true);
    expect(seen).toHaveLength(2);
    expect(Object.keys(seen[0]!.questions)).toHaveLength(64);
    expect(Object.keys(seen[1]!.questions)).toHaveLength(6);
    expect(seen[1]!.questions.u64).toBeDefined();
    expect(seen[1]!.questions.u69).toBeDefined();
    const out = JSON.parse(decoder.decode(res.bytes)) as typeof payload;
    expect(validateCompactedPayload(payload, out, "anthropic-messages")).toEqual({ ok: true });
    expect(JSON.stringify(out.messages)).toContain("turn 69 work log");
    expect(out.messages.slice(-2)).toEqual(payload.messages.slice(-2));
  });

  test("OpenAI Chat Completions preserves system/developer messages, tools and multi-tool_calls groups", async () => {
    const payload = {
      model: "glm-5",
      tools: [{ type: "function", function: { name: "run_cmd", parameters: { type: "object" } } }],
      messages: [
        { role: "system", content: "Immutable system prompt." },
        { role: "developer", content: "Immutable developer instruction." },
        { role: "user", content: makeLongText("older chat turn one", 180) },
        { role: "assistant", content: makeLongText("older assistant reply one", 180) },
        { role: "user", content: makeLongText("older chat turn two", 180) },
        { role: "assistant", content: makeLongText("older assistant reply two", 180) },
        // Multi-tool call group straddling preserveRecentMessages=3: assistant + tool(c1) + tool(c2) must stay atomic!
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "run_cmd", arguments: "{\"cmd\":\"ls\"}" } },
            { id: "call_2", type: "function", function: { name: "run_cmd", arguments: "{\"cmd\":\"pwd\"}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "a.ts\nb.ts" },
        { role: "tool", tool_call_id: "call_2", content: "/workspace" },
        { role: "assistant", content: "Found two files." },
        { role: "user", content: "Run tests next." },
      ],
    };

    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 500, targetTokens: 300, preserveRecentMessages: 3 }), {
      fetch: mockSystemoneFetch(() => 0.12),
      binaryExists: () => false,
    });

    const res = await compactor.maybeCompact({
      app: "agents-zai",
      provider: "zai",
      style: "openai",
      rest: "/chat/completions",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(payload)),
      model: "glm-5",
    });

    expect(res.compacted).toBe(true);
    const out = JSON.parse(decoder.decode(res.bytes)) as typeof payload;
    expect(out.tools).toEqual(payload.tools);
    expect(out.messages[0]).toEqual(payload.messages[0]);
    expect(out.messages[1]).toEqual(payload.messages[1]);
    expect(out.messages[2]!.role).toBe("user");
    expect(String(out.messages[2]!.content)).toContain("[Earlier conversation compacted]");
    expect(out.messages.slice(-5)).toEqual(payload.messages.slice(-5));
    expect(validateCompactedPayload(payload, out, "openai-chat")).toEqual({ ok: true });
  });

  test("OpenAI/Codex Responses preserves instructions, tools, reasoning and function_call/output pairing", async () => {
    const payload = {
      model: "gpt-5.3-codex",
      instructions: "Follow repository rules strictly.",
      tools: [{ type: "function", name: "shell", parameters: { type: "object" } }],
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "Workspace policy." }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: makeLongText("earlier codex prompt", 180) }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: makeLongText("earlier codex output", 180) }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: makeLongText("earlier codex prompt 2", 180) }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: makeLongText("earlier codex output 2", 180) }] },
        // Atomic reasoning + parallel function_call + custom_tool_call + outputs at boundary
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Checking status" }] },
        { type: "function_call", call_id: "fc_1", name: "shell", arguments: "{\"cmd\":\"git status\"}" },
        { type: "custom_tool_call", call_id: "fc_2", name: "apply_patch", input: "*** Begin Patch" },
        { type: "function_call_output", call_id: "fc_1", output: "clean" },
        { type: "custom_tool_call_output", call_id: "fc_2", output: "patched" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "Continue." }] },
      ],
    };

    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 500, targetTokens: 300, preserveRecentMessages: 3 }), {
      fetch: mockSystemoneFetch(() => 0.1),
      binaryExists: () => false,
    });

    const res = await compactor.maybeCompact({
      app: "agents-codex",
      provider: "codex",
      style: "openai",
      rest: "/responses",
      headers: new Headers({ "x-ais-role": "subagent" }),
      bytes: encoder.encode(JSON.stringify(payload)),
      model: "gpt-5.3-codex",
    });

    expect(res.compacted).toBe(true);
    expect(res.role).toBe("subagent");
    expect(res.modelFamily).toBe("gpt-5");

    const out = JSON.parse(decoder.decode(res.bytes)) as typeof payload;
    expect(out.instructions).toBe(payload.instructions);
    expect(out.tools).toEqual(payload.tools);
    // Developer item preserved first, compacted marker second, then the entire atomic 6-item tail.
    expect(out.input[0]).toEqual(payload.input[0]);
    expect(JSON.stringify(out.input[1])).toContain("[Earlier conversation compacted]");
    expect(out.input.slice(-6)).toEqual(payload.input.slice(-6));
    expect(validateCompactedPayload(payload, out, "openai-responses")).toEqual({ ok: true });
  });

  test("Gemini public and Code Assist envelopes preserve systemInstruction, tools and functionCall/functionResponse pairs", async () => {
    const inner = {
      systemInstruction: { parts: [{ text: "Gemini system policy." }] },
      tools: [{ functionDeclarations: [{ name: "search", description: "Search code" }] }],
      generationConfig: { temperature: 0.2 },
      contents: [
        { role: "user", parts: [{ text: makeLongText("gemini older prompt 1", 180) }] },
        { role: "model", parts: [{ text: makeLongText("gemini older model reply 1", 180) }] },
        { role: "user", parts: [{ text: makeLongText("gemini older prompt 2", 180) }] },
        { role: "model", parts: [{ text: makeLongText("gemini older model reply 2", 180) }] },
        // ID-less functionCall + functionResponse pair right at boundary
        { role: "model", parts: [{ functionCall: { name: "search", args: { q: "compaction" } } }] },
        { role: "user", parts: [{ functionResponse: { name: "search", response: { hits: 2 } } }] },
        { role: "model", parts: [{ text: "Found 2 hits." }] },
        { role: "user", parts: [{ text: "Summarise them." }] },
      ],
    };

    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 500, targetTokens: 300, preserveRecentMessages: 3 }), {
      fetch: mockSystemoneFetch((qid) => (qid === "u1" ? 0.5 : 0.1)),
      binaryExists: () => false,
    });

    // 1) Public Gemini generateContent
    const pubRes = await compactor.maybeCompact({
      app: "agents-gemini",
      provider: "gemini",
      style: "gemini",
      rest: "/v1beta/models/gemini-3-pro:generateContent",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(inner)),
      model: "gemini-3-pro",
    });
    expect(pubRes.compacted).toBe(true);
    const pubOut = JSON.parse(decoder.decode(pubRes.bytes)) as typeof inner;
    expect(pubOut.systemInstruction).toEqual(inner.systemInstruction);
    expect(pubOut.tools).toEqual(inner.tools);
    expect(pubOut.generationConfig).toEqual(inner.generationConfig);
    expect(pubOut.contents[0]!.role).toBe("user");
    for (let i = 1; i < pubOut.contents.length; i++) {
      expect(pubOut.contents[i]!.role).not.toBe(pubOut.contents[i - 1]!.role);
    }
    expect(pubOut.contents.slice(-4)).toEqual(inner.contents.slice(-4));
    expect(validateCompactedPayload(inner, pubOut, "gemini-contents")).toEqual({ ok: true });

    // 2) Code Assist envelope
    const envelope = { project: "synthetic-proj", model: "gemini-3-pro", requestId: "req-1", request: inner };
    const caRes = await compactor.maybeCompact({
      app: "agents-gemini",
      provider: "gemini",
      style: "gemini",
      rest: "/v1internal:streamGenerateContent",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(envelope)),
      model: "gemini-3-pro",
    });
    expect(caRes.compacted).toBe(true);
    expect(caRes.format).toBe("gemini-codeassist");
    const caOut = JSON.parse(decoder.decode(caRes.bytes)) as typeof envelope;
    expect(caOut.project).toBe("synthetic-proj");
    expect(caOut.request.systemInstruction).toEqual(inner.systemInstruction);
    expect(caOut.request.tools).toEqual(inner.tools);
    for (let i = 1; i < caOut.request.contents.length; i++) {
      expect(caOut.request.contents[i]!.role).not.toBe(caOut.request.contents[i - 1]!.role);
    }
    expect(caOut.request.contents.slice(-4)).toEqual(inner.contents.slice(-4));
    expect(validateCompactedPayload(envelope, caOut, "gemini-codeassist")).toEqual({ ok: true });
  });

  test("validateCompactedPayload rejects orphaned tool results, orphaned calls and mutated system prompts", () => {
    const origAnthropic = {
      system: "Keep me",
      tools: [{ name: "bash" }],
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ],
    };
    // Dropped tool_use leaving orphan tool_result
    expect(
      validateCompactedPayload(
        origAnthropic,
        {
          system: "Keep me",
          tools: [{ name: "bash" }],
          messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }],
        },
        "anthropic-messages",
      ),
    ).toEqual({ ok: false, reason: "orphan_tool_result" });

    // Dropped tool_result leaving orphan tool_use
    expect(
      validateCompactedPayload(
        origAnthropic,
        {
          system: "Keep me",
          tools: [{ name: "bash" }],
          messages: [
            { role: "user", content: "summary" },
            { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] },
          ],
        },
        "anthropic-messages",
      ),
    ).toEqual({ ok: false, reason: "orphan_tool_call" });

    // Mutated system instruction
    expect(
      validateCompactedPayload(
        origAnthropic,
        {
          system: "Changed!",
          tools: [{ name: "bash" }],
          messages: [{ role: "user", content: "ok" }],
        },
        "anthropic-messages",
      ),
    ).toEqual({ ok: false, reason: "header_mutated:system" });

    // Gemini ID-less orphaned functionCall
    const origGemini = {
      contents: [
        { role: "user", parts: [{ text: "start" }] },
        { role: "model", parts: [{ functionCall: { name: "search", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "search", response: {} } }] },
      ],
    };
    expect(
      validateCompactedPayload(
        origGemini,
        {
          contents: [
            { role: "user", parts: [{ text: "summary" }] },
            { role: "model", parts: [{ functionCall: { name: "search", args: {} } }] },
          ],
        },
        "gemini-contents",
      ),
    ).toEqual({ ok: false, reason: "orphan_adjacent_tool_call" });
  });

  test("groupAtomicTurns merges interleaved tool call intervals atomically", () => {
    const groups = groupAtomicTurns(
      [
        { type: "message", role: "user", content: "a" },
        { type: "reasoning", id: "r1" },
        { type: "function_call", call_id: "c1", name: "f1", arguments: "{}" },
        { type: "function_call", call_id: "c2", name: "f2", arguments: "{}" },
        { type: "function_call_output", call_id: "c2", output: "2" },
        { type: "function_call_output", call_id: "c1", output: "1" },
        { type: "message", role: "assistant", content: "done" },
      ],
      "openai-responses",
    );
    expect(groups).toHaveLength(3);
    expect(groups[1]!.items).toHaveLength(5);
  });
});

describe("choice-hook priority, systemone tiers and fail-open guarantees", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function makeOversizedAnthropic(): Record<string, unknown> {
    return {
      model: "claude-sonnet-4-5",
      system: "System instructions.",
      tools: [{ name: "edit", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: makeLongText("old turn 1", 200) },
        { role: "assistant", content: makeLongText("old reply 1", 200) },
        { role: "user", content: makeLongText("old turn 2", 200) },
        { role: "assistant", content: makeLongText("old reply 2", 200) },
        { role: "user", content: "recent 1" },
        { role: "assistant", content: "recent 2" },
        { role: "user", content: "recent 3" },
        { role: "assistant", content: "recent 4" },
      ],
    };
  }

  test("prefers native choice-hook compact binary over /v1/systemone (including real executable subprocess)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ais-compaction-bin-"));
    tempDirs.push(dir);
    const fakeBin = join(dir, "choice-hook");
    // Tiny bun-runnable script acting as `/usr/local/bin/choice-hook compact`.
    writeFileSync(
      fakeBin,
      `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] !== "compact") process.exit(2);
const raw = await new Response(Bun.stdin.stream()).text();
const req = JSON.parse(raw);
const out = {
  ...req,
  messages: [
    { role: "user", content: "[Compacted by native choice-hook]" },
    { role: "assistant", content: "Ack." },
    ...req.messages.slice(-4),
  ],
};
process.stdout.write(JSON.stringify(out));
`,
    );
    chmodSync(fakeBin, 0o755);

    let systemoneCalled = false;
    const compactor = new GatewayCompactor(makeConfig({ choiceHookBin: fakeBin, triggerTokens: 400, targetTokens: 250 }), {
      fetch: (async () => {
        systemoneCalled = true;
        return new Response("{}", { status: 500 });
      }) as unknown as typeof fetch,
    });

    const payload = makeOversizedAnthropic();
    const res = await compactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(payload)),
      model: "claude-sonnet-4-5",
    });

    expect(res.compacted).toBe(true);
    expect(res.engine).toBe("choice-hook");
    expect(systemoneCalled).toBe(false);
    const out = JSON.parse(decoder.decode(res.bytes)) as { messages: Array<{ content: string }> };
    expect(out.messages[0]!.content).toBe("[Compacted by native choice-hook]");
  });

  test("rejects choice-hook output that breaks tool-call pairing and falls back to /v1/systemone", async () => {
    const payload = {
      model: "claude-opus-4-5",
      system: "System instructions.",
      tools: [{ name: "read_file", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: makeLongText("old turn", 250) },
        { role: "assistant", content: makeLongText("old reply", 250) },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read_file", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
        { role: "assistant", content: "done" },
        { role: "user", content: "next" },
      ],
    };
    let systemoneCalled = false;
    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 400, targetTokens: 250, preserveRecentMessages: 3 }), {
      binaryExists: () => true,
      execChoiceHook: async () => ({
        ok: true,
        exitCode: 0,
        // Broken output: drops tool_use while keeping tool_result.
        stdout: encoder.encode(
          JSON.stringify({
            ...payload,
            messages: [
              { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
              { role: "assistant", content: "done" },
              { role: "user", content: "next" },
            ],
          }),
        ),
      }),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        systemoneCalled = true;
        return mockSystemoneFetch(() => 0.1)(input, init);
      }) as unknown as typeof fetch,
    });

    const res = await compactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(payload)),
      model: "claude-opus-4-5",
    });

    expect(systemoneCalled).toBe(true);
    expect(res.compacted).toBe(true);
    expect(res.engine).toBe("systemone-snap");
    const out = JSON.parse(decoder.decode(res.bytes)) as typeof payload;
    expect(validateCompactedPayload(payload, out, "anthropic-messages")).toEqual({ ok: true });
  });

  test("falls back to SubQ Snap 384k when choice-hook fails or times out, then to Jev 32k when Snap fails", async () => {
    const calls: Array<{ url: string; model: string }> = [];
    const compactor = new GatewayCompactor(
      makeConfig({
        triggerTokens: 400,
        targetTokens: 250,
        jevUrl: "http://jev.test/v1/systemone",
        jevModel: "jev",
      }),
      {
        binaryExists: () => true,
        execChoiceHook: async () => ({ ok: false, exitCode: 1, stdout: new Uint8Array(0), error: "unknown_subcommand" }),
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const body = assertSystemoneRequest(String(init?.body ?? ""));
          calls.push({ url, model: body.model });
          if (url.includes("systemone.test")) {
            return new Response("upstream down", { status: 503 });
          }
          const answers: Record<string, { noul: number }> = {};
          for (const qid of Object.keys(body.questions)) answers[qid] = { noul: 0.1 };
          return new Response(JSON.stringify({ model: "jev-1", answers }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch,
      },
    );

    const res = await compactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: encoder.encode(JSON.stringify(makeOversizedAnthropic())),
      model: "claude-sonnet-4-5",
    });

    expect(res.compacted).toBe(true);
    expect(res.engine).toBe("systemone-jev");
    expect(calls).toEqual([
      { url: "http://systemone.test/v1/systemone", model: "subq-snap-latest" },
      { url: "http://jev.test/v1/systemone", model: "jev" },
    ]);
  });

  test("strictly fails open on timeout, network error, missing backend, or too few turns", async () => {
    const orig = makeOversizedAnthropic();
    const origBytes = encoder.encode(JSON.stringify(orig));

    // 1) Timeout
    const timeoutMetrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const slowCompactor = new GatewayCompactor(
      makeConfig({ triggerTokens: 400, targetTokens: 250, systemoneTimeoutMs: 30 }),
      {
        metrics: timeoutMetrics,
        binaryExists: () => false,
        fetch: ((_u: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "TimeoutError")), { once: true });
          })) as unknown as typeof fetch,
      },
    );
    const timeoutRes = await slowCompactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: origBytes,
      model: "claude-opus-4-5",
    });
    expect(timeoutRes.compacted).toBe(false);
    expect(timeoutRes.outcome).toBe("timeout");
    expect(timeoutRes.bytes).toBe(origBytes);
    expect(timeoutMetrics.render()).toContain(
      'compaction_events_total{trigger="threshold",provider="claude",outcome="timeout",role="main",model_family="opus"} 1',
    );

    // 2) Fetch exception -> fail open with original bytes
    const errCompactor = new GatewayCompactor(makeConfig({ triggerTokens: 400, targetTokens: 250 }), {
      binaryExists: () => false,
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    const errRes = await errCompactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: origBytes,
      model: "claude-opus-4-5",
    });
    expect(errRes.compacted).toBe(false);
    expect(errRes.outcome).toBe("error");
    expect(errRes.bytes).toBe(origBytes);

    // 3) No binary and no systemone API key / explicit URL -> fail_open
    const noBackendCompactor = new GatewayCompactor(
      makeConfig({
        triggerTokens: 400,
        targetTokens: 250,
        systemoneUrl: COMPACTION_DEFAULT_SYSTEMONE_URL,
        systemoneUrlExplicit: false,
        systemoneApiKey: undefined,
        jevUrl: undefined,
      }),
      { binaryExists: () => false },
    );
    const noBackendRes = await noBackendCompactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: origBytes,
      model: "claude-opus-4-5",
    });
    expect(noBackendRes.compacted).toBe(false);
    expect(noBackendRes.outcome).toBe("fail_open");
    expect(noBackendRes.bytes).toBe(origBytes);

    // 4) Too few turns to compact without violating preserveRecentMessages -> skipped
    const fewTurns = {
      model: "claude-opus-4-5",
      messages: [
        { role: "user", content: makeLongText("huge single turn", 400) },
        { role: "assistant", content: makeLongText("huge single reply", 400) },
      ],
    };
    const fewBytes = encoder.encode(JSON.stringify(fewTurns));
    const skipCompactor = new GatewayCompactor(makeConfig({ triggerTokens: 400, targetTokens: 250, preserveRecentMessages: 6 }), {
      binaryExists: () => false,
      fetch: mockSystemoneFetch(),
    });
    const skipRes = await skipCompactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: fewBytes,
      model: "claude-opus-4-5",
    });
    expect(skipRes.compacted).toBe(false);
    expect(skipRes.outcome).toBe("skipped");
    expect(skipRes.bytes).toBe(fewBytes);

    // 5) Bad JSON or invalid answers shape -> fail open cleanly
    const badAnsCompactor = new GatewayCompactor(makeConfig({ triggerTokens: 400, targetTokens: 250 }), {
      binaryExists: () => false,
      fetch: (async () =>
        new Response(JSON.stringify({ model: "subq-snap-1.2", answers: { u0: { noul: 2.5 } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    const badAnsRes = await badAnsCompactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: origBytes,
      model: "claude-opus-4-5",
    });
    expect(badAnsRes.compacted).toBe(false);
    expect(badAnsRes.outcome).toBe("error");
    expect(badAnsRes.reason).toBe("systemone_invalid_answers");
    expect(badAnsRes.bytes).toBe(origBytes);
  });

  test("logs HTTP status and secret-redacted error body snippet (max 120 chars) on non-200 /v1/systemone responses", async () => {
    const origBytes = encoder.encode(JSON.stringify(makeOversizedAnthropic()));
    const logs: string[] = [];
    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 400, targetTokens: 250 }), {
      binaryExists: () => false,
      log: (line) => logs.push(line),
      fetch: (async () =>
        new Response(
          `{"error":"invalid schema near field state; auth Bearer SYNTHETIC_FIXTURE_secret_token_999 key sk-SYNTHETIC_FIXTURE_key_999999 ${"extra ".repeat(40)}"}`,
          { status: 422, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    });

    const res = await compactor.maybeCompact({
      app: "agents-claude",
      provider: "claude",
      style: "anthropic",
      rest: "/v1/messages",
      headers: new Headers(),
      bytes: origBytes,
      model: "claude-opus-4-5",
    });

    expect(res.compacted).toBe(false);
    expect(res.outcome).toBe("error");
    expect(res.reason).toBe("systemone_http_422");
    expect(res.bytes).toBe(origBytes);

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const httpErrLog = parsedLogs.find((l) => l.event === "gateway_compaction_systemone_http_error");
    expect(httpErrLog).toBeDefined();
    expect(httpErrLog!.status).toBe(422);
    expect(httpErrLog!.engine).toBe("systemone-snap");
    const snippet = String(httpErrLog!.error_snippet ?? "");
    expect(snippet.length).toBeGreaterThan(0);
    expect(snippet.length).toBeLessThanOrEqual(120);
    expect(snippet).toContain("[redacted]");
    expect(snippet).not.toContain("SYNTHETIC_FIXTURE_secret_token_999");
    expect(snippet).not.toContain("SYNTHETIC_FIXTURE_key_999999");
  });
});

describe("gateway proxy end-to-end integration and Prometheus metrics", () => {
  test("compacts oversized requests across Claude, Codex, Gemini, and Grok through createGatewayApp and emits Prometheus metrics", async () => {
    const upstreamSeen: Array<{ path: string; body: string }> = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        upstreamSeen.push({ path: u.pathname, body: await req.text() });
        return new Response(JSON.stringify({ id: "ok", usage: { input_tokens: 100, output_tokens: 20 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const logs: string[] = [];

    const compactor = new GatewayCompactor(
      makeConfig({
        triggerTokens: 500,
        targetTokens: 250,
        preserveRecentMessages: 2,
      }),
      {
        fetch: mockSystemoneFetch(() => 0.15),
        metrics,
        log: (line) => logs.push(line),
        binaryExists: () => false,
      },
    );

    const deps: GatewayDeps = {
      sleep: async () => {},
      store,
      ledger,
      creds: {
        get: async (_provider: string, identity: string) => ({
          identity,
          accessToken: `SYNTHETIC_FIXTURE-tok-${identity}`,
          projectId: "synthetic-project",
          accountId: "synthetic-acct",
        }),
        refreshAfter401: async () => {
          throw new Error("no refresh");
        },
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["id1"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      now: () => NOW,
      metrics,
      compaction: compactor,
      log: () => {},
    };

    try {
      const apps: Array<{ name: string; provider: GatewayProvider; style: ApiStyle }> = [
        { name: "agents-claude", provider: "claude", style: "anthropic" },
        { name: "agents-codex", provider: "codex", style: "openai" },
        { name: "agents-gemini", provider: "gemini", style: "gemini" },
        { name: "agents-grok", provider: "grok", style: "openai" },
        { name: "agents-opencode", provider: "opencode", style: "openai" },
        { name: "agents-zai", provider: "zai", style: "anthropic" },
        { name: "agents-kimi", provider: "kimi", style: "openai" },
      ];
      const tokens = new Map<string, string>();
      for (const a of apps) {
        const record: GatewayApp = {
          name: a.name,
          owner: "o",
          namespace: "agents",
          provider: a.provider,
          style: a.style,
          target: { kind: "pin", identity: "id1" },
          state: "active",
          createdAt: NOW.toISOString(),
        };
        await store.putApp(record);
        const t = generateToken();
        await store.addToken({ app: a.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
        tokens.set(a.name, t.token);
      }

      const gateway = createGatewayApp(deps);

      // 1. Claude /v1/messages (subagent)
      const claudeReq = {
        model: "claude-opus-4-5",
        system: "Claude system prompt",
        messages: [
          { role: "user", content: makeLongText("claude old 1", 200) },
          { role: "assistant", content: makeLongText("claude old 2", 200) },
          { role: "user", content: makeLongText("claude old 3", 200) },
          { role: "assistant", content: makeLongText("claude old 4", 200) },
          { role: "user", content: "latest user question" },
          { role: "assistant", content: "latest assistant answer" },
        ],
      };
      const claudeRes = await gateway.request("http://gw.test/agents-claude/v1/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.get("agents-claude")}`,
          "content-type": "application/json",
          "x-ais-role": "subagent",
        },
        body: JSON.stringify(claudeReq),
      });
      expect(claudeRes.status).toBe(200);
      const sentClaude = JSON.parse(upstreamSeen[0]!.body) as typeof claudeReq;
      expect(sentClaude.system).toBe("Claude system prompt");
      expect(sentClaude.messages.length).toBeLessThan(claudeReq.messages.length);
      expect(estimatePayloadTokens(sentClaude, "anthropic-messages").totalTokens).toBeLessThan(
        estimatePayloadTokens(claudeReq, "anthropic-messages").totalTokens,
      );

      // 2. Codex /responses (main)
      const codexReq = {
        model: "gpt-5.3-codex",
        instructions: "Codex instructions",
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: makeLongText("codex old 1", 200) }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: makeLongText("codex old 2", 200) }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: makeLongText("codex old 3", 200) }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: makeLongText("codex old 4", 200) }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "codex recent 1" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "codex recent 2" }] },
        ],
      };
      const codexRes = await gateway.request("http://gw.test/agents-codex/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.get("agents-codex")}`,
          "content-type": "application/json",
          "x-session-id": "codex-sess-1",
        },
        body: JSON.stringify(codexReq),
      });
      expect(codexRes.status).toBe(200);
      const sentCodex = JSON.parse(upstreamSeen[1]!.body) as typeof codexReq;
      expect(sentCodex.instructions).toBe("Codex instructions");
      expect(sentCodex.input.length).toBeLessThan(codexReq.input.length);

      // 3. Gemini public generateContent (wrapped by adapter.prepare after compaction!)
      const geminiReq = {
        systemInstruction: { parts: [{ text: "Gemini instructions" }] },
        contents: [
          { role: "user", parts: [{ text: makeLongText("gemini old 1", 200) }] },
          { role: "model", parts: [{ text: makeLongText("gemini old 2", 200) }] },
          { role: "user", parts: [{ text: makeLongText("gemini old 3", 200) }] },
          { role: "model", parts: [{ text: makeLongText("gemini old 4", 200) }] },
          { role: "user", parts: [{ text: "gemini recent 1" }] },
          { role: "model", parts: [{ text: "gemini recent 2" }] },
        ],
      };
      const geminiRes = await gateway.request("http://gw.test/agents-gemini/v1beta/models/gemini-3-pro:generateContent", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.get("agents-gemini")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(geminiReq),
      });
      expect(geminiRes.status).toBe(200);
      const sentGemini = JSON.parse(upstreamSeen[2]!.body) as { request: typeof geminiReq };
      expect(sentGemini.request.systemInstruction).toEqual(geminiReq.systemInstruction);
      expect(sentGemini.request.contents.length).toBeLessThan(geminiReq.contents.length);

      // 4. Grok /chat/completions (explicit header trigger on small payload)
      const grokReq = {
        model: "grok-code-fast-1",
        messages: [
          { role: "system", content: "Grok sys" },
          { role: "user", content: makeLongText("grok old", 100) },
          { role: "assistant", content: makeLongText("grok reply", 100) },
          { role: "user", content: "recent a" },
          { role: "assistant", content: "recent b" },
        ],
      };
      const grokRes = await gateway.request("http://gw.test/agents-grok/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.get("agents-grok")}`,
          "content-type": "application/json",
          "x-ais-compact": "1",
          "x-ais-role": "one-shot",
        },
        body: JSON.stringify(grokReq),
      });
      expect(grokRes.status).toBe(200);
      const sentGrok = JSON.parse(upstreamSeen[3]!.body) as typeof grokReq;
      expect(sentGrok.messages[0]).toEqual(grokReq.messages[0]);
      expect(JSON.stringify(sentGrok.messages)).toContain("[Earlier conversation compacted]");

      // 5. OpenCode /chat/completions
      const opencodeReq = {
        model: "qwen3-coder",
        messages: [
          { role: "system", content: "OpenCode sys" },
          { role: "user", content: makeLongText("opencode old 1", 200) },
          { role: "assistant", content: makeLongText("opencode old 2", 200) },
          { role: "user", content: makeLongText("opencode old 3", 200) },
          { role: "assistant", content: makeLongText("opencode old 4", 200) },
          { role: "user", content: "opencode recent 1" },
          { role: "assistant", content: "opencode recent 2" },
        ],
      };
      const opencodeRes = await gateway.request("http://gw.test/agents-opencode/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.get("agents-opencode")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(opencodeReq),
      });
      expect(opencodeRes.status).toBe(200);
      const sentOpencode = JSON.parse(upstreamSeen[4]!.body) as typeof opencodeReq;
      expect(sentOpencode.messages.length).toBeLessThan(opencodeReq.messages.length);
      expect(JSON.stringify(sentOpencode.messages)).toContain("[Earlier conversation compacted]");

      // 6. Z.AI (Anthropic style) /v1/messages
      const zaiReq = {
        model: "glm-5",
        system: "ZAI sys",
        messages: [
          { role: "user", content: makeLongText("zai old 1", 200) },
          { role: "assistant", content: makeLongText("zai old 2", 200) },
          { role: "user", content: makeLongText("zai old 3", 200) },
          { role: "assistant", content: makeLongText("zai old 4", 200) },
          { role: "user", content: "zai recent 1" },
          { role: "assistant", content: "zai recent 2" },
        ],
      };
      const zaiRes = await gateway.request("http://gw.test/agents-zai/v1/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.get("agents-zai")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(zaiReq),
      });
      expect(zaiRes.status).toBe(200);
      const sentZai = JSON.parse(upstreamSeen[5]!.body) as typeof zaiReq;
      expect(sentZai.messages.length).toBeLessThan(zaiReq.messages.length);
      expect(JSON.stringify(sentZai.messages)).toContain("[Earlier conversation compacted]");

      // 7. Kimi /chat/completions
      const kimiReq = {
        model: "kimi-k2.5",
        messages: [
          { role: "system", content: "Kimi sys" },
          { role: "user", content: makeLongText("kimi old 1", 200) },
          { role: "assistant", content: makeLongText("kimi old 2", 200) },
          { role: "user", content: makeLongText("kimi old 3", 200) },
          { role: "assistant", content: makeLongText("kimi old 4", 200) },
          { role: "user", content: "kimi recent 1" },
          { role: "assistant", content: "kimi recent 2" },
        ],
      };
      const kimiRes = await gateway.request("http://gw.test/agents-kimi/chat/completions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens.get("agents-kimi")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(kimiReq),
      });
      expect(kimiRes.status).toBe(200);
      const sentKimi = JSON.parse(upstreamSeen[6]!.body) as typeof kimiReq;
      expect(sentKimi.messages.length).toBeLessThan(kimiReq.messages.length);
      expect(JSON.stringify(sentKimi.messages)).toContain("[Earlier conversation compacted]");

      // Verify Prometheus exposition contains exact required metrics and labels.
      const prom = metrics.render();
      expect(prom).toContain(
        'compaction_events_total{trigger="threshold",provider="claude",outcome="compacted",role="subagent",model_family="opus"} 1',
      );
      expect(prom).toContain(
        'compaction_events_total{trigger="threshold",provider="codex",outcome="compacted",role="main",model_family="gpt-5"} 1',
      );
      expect(prom).toContain(
        'compaction_events_total{trigger="threshold",provider="gemini",outcome="compacted",role="main",model_family="gemini-3"} 1',
      );
      expect(prom).toContain(
        'compaction_events_total{trigger="header",provider="grok",outcome="compacted",role="one_shot",model_family="grok"} 1',
      );
      expect(prom).toContain(
        'compaction_events_total{trigger="threshold",provider="opencode",outcome="compacted",role="main",model_family="qwen"} 1',
      );
      expect(prom).toContain(
        'compaction_events_total{trigger="threshold",provider="zai",outcome="compacted",role="main",model_family="glm"} 1',
      );
      expect(prom).toContain(
        'compaction_events_total{trigger="threshold",provider="kimi",outcome="compacted",role="main",model_family="kimi"} 1',
      );
      expect(prom).toMatch(/compaction_tokens_freed_total\{trigger="threshold",provider="claude",role="subagent",model_family="opus"\} [1-9]\d*/);
      expect(prom).toMatch(/compaction_tokens_freed_total\{trigger="threshold",provider="codex",role="main",model_family="gpt-5"\} [1-9]\d*/);
      expect(prom).toMatch(/compaction_tokens_freed_total\{trigger="threshold",provider="gemini",role="main",model_family="gemini-3"\} [1-9]\d*/);

      // Verify logs never leak prompt text.
      expect(logs.length).toBe(7);
      for (const line of logs) {
        expect(line).not.toContain("Claude system prompt");
        expect(line).not.toContain("claude old 1");
      }
    } finally {
      await upstream.stop(true);
      await ledger.close();
    }
  });

  test("fail-open end-to-end: upstream still receives original unmodified body and answers 200 when compaction backend errors", async () => {
    let receivedBody = "";
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        receivedBody = await req.text();
        return new Response(JSON.stringify({ id: "msg_1", usage: { input_tokens: 500, output_tokens: 10 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const store = new MemoryGatewayStore();
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
    const compactor = new GatewayCompactor(makeConfig({ triggerTokens: 400, targetTokens: 200, preserveRecentMessages: 2 }), {
      fetch: (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch,
      metrics,
      binaryExists: () => false,
    });

    const deps: GatewayDeps = {
      sleep: async () => {},
      store,
      ledger,
      creds: {
        get: async (_provider: string, identity: string) => ({ identity, accessToken: `SYNTHETIC_FIXTURE-tok-${identity}` }),
        refreshAfter401: async () => {
          throw new Error("no refresh");
        },
      } as unknown as GatewayDeps["creds"],
      usageFor: async () => undefined,
      poolMembers: async () => ["id1"],
      fetch: ((input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(`http://127.0.0.1:${upstream.port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      now: () => NOW,
      metrics,
      compaction: compactor,
      log: () => {},
    };

    try {
      const app: GatewayApp = {
        name: "agents-claude",
        owner: "o",
        namespace: "agents",
        provider: "claude",
        style: "anthropic",
        target: { kind: "pin", identity: "id1" },
        state: "active",
        createdAt: NOW.toISOString(),
      };
      await store.putApp(app);
      const t = generateToken();
      await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });

      const body = JSON.stringify({
        model: "claude-opus-4-5",
        messages: [
          { role: "user", content: makeLongText("old turn", 250) },
          { role: "assistant", content: makeLongText("old reply", 250) },
          { role: "user", content: "recent 1" },
          { role: "assistant", content: "recent 2" },
        ],
      });

      const res = await createGatewayApp(deps).request("http://gw.test/agents-claude/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json" },
        body,
      });
      expect(res.status).toBe(200);
      expect(receivedBody).toBe(body);
      expect(metrics.render()).toContain(
        'compaction_events_total{trigger="threshold",provider="claude",outcome="error",role="main",model_family="opus"} 1',
      );
    } finally {
      await upstream.stop(true);
      await ledger.close();
    }
  });
});
