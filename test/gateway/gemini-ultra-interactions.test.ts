import { describe, expect, test } from "bun:test";
import {
  GEMINI_INTERACTIONS_URL,
  GEMINI_INTERACTIONS_USER_AGENT,
  MODELS_DEV_CATALOG_URL,
  mapModelsDevGoogleCatalog,
  resolveUltraModel,
  translateInteractionsResponse,
  toJsonSchema,
  translateToInteractionsRequest,
} from "../../src/gateway/gemini-interactions.ts";
import { classifyGeminiError } from "../../src/gateway/gemini-wire.ts";
import { fetchGeminiUsage } from "../../src/gateway/gemini-quota.ts";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const enc = new TextEncoder();

function sseResponse(events: unknown[], status = 200): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

describe("Google AI Ultra Interactions API translator", () => {
  test("resolveUltraModel accepts any non-empty model ID and splits thinking-level suffixes without a hardcoded list", () => {
    for (const m of ["gemini-4-hydrogen", "gemini-4-neon", "gemini-5-preview", "gemini-2.5-pro"]) {
      expect(resolveUltraModel(m)).toEqual({ model: m });
      expect(resolveUltraModel(`models/${m}`)).toEqual({ model: m });
    }
    expect(resolveUltraModel("gemini-4-hydrogen-high")).toEqual({ model: "gemini-4-hydrogen", thinkingLevel: "high" });
    expect(resolveUltraModel("models/gemini-4-neon-medium")).toEqual({ model: "gemini-4-neon", thinkingLevel: "medium" });
    expect(resolveUltraModel("gemini-5-future-low")).toEqual({ model: "gemini-5-future", thinkingLevel: "low" });
    expect(resolveUltraModel("gemini-5-future-minimal")).toEqual({ model: "gemini-5-future", thinkingLevel: "minimal" });
    expect(resolveUltraModel("")).toBeUndefined();
    expect(resolveUltraModel("   ")).toBeUndefined();
    expect(resolveUltraModel("models/")).toBeUndefined();
  });

  test("mapModelsDevGoogleCatalog filters dynamically by capability and maps to Gemini v1beta/models shape", () => {
    const catalog = {
      google: {
        models: {
          "gemini-5-future": {
            name: "Gemini 5 Future",
            tool_call: true,
            modalities: { input: ["text", "image"], output: ["text"] },
            limit: { context: 1_048_576, output: 65_536 },
          },
          "gemini-4-hydrogen": {
            tool_call: true,
            modalities: { input: ["text"], output: ["text"] },
          },
          "gemini-embedding-001": {
            name: "Gemini Embedding",
            tool_call: false,
            modalities: { input: ["text"], output: ["text"] },
          },
          "gemini-2.5-flash-preview-tts": {
            name: "Gemini TTS",
            tool_call: true,
            modalities: { input: ["text"], output: ["audio"] },
          },
          "gemini-2.5-flash-image": {
            name: "Gemini Image Only",
            tool_call: true,
            modalities: { input: ["text"], output: ["image"] },
          },
          "lyria-002": {
            name: "Lyria",
            tool_call: true,
            modalities: { input: ["text"], output: ["text"] },
          },
          "imagen-4.0": {
            name: "Imagen",
            tool_call: true,
            modalities: { input: ["text"], output: ["text"] },
          },
          "gemini-no-tool-call": {
            name: "No Tool Call",
            modalities: { input: ["text"], output: ["text"] },
          },
        },
      },
    };
    const mapped = mapModelsDevGoogleCatalog(catalog);
    expect(mapped).toEqual({
      models: [
        {
          name: "models/gemini-4-hydrogen",
          version: "ais-google-ai-plan",
          displayName: "Gemini 4 Hydrogen",
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
        {
          name: "models/gemini-5-future",
          version: "ais-google-ai-plan",
          displayName: "Gemini 5 Future",
          inputTokenLimit: 1_048_576,
          outputTokenLimit: 65_536,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
      ],
    });
    expect(mapModelsDevGoogleCatalog({ google: { models: {} } })).toBeUndefined();
    expect(mapModelsDevGoogleCatalog({})).toBeUndefined();
    expect(mapModelsDevGoogleCatalog(null)).toBeUndefined();
  });

  describe("thought summaries (OpenCode sends no thinkingConfig without an effort variant)", () => {
    const gen = (generationConfig: unknown, model = "gemini-4-neon") => {
      const res = translateToInteractionsRequest(
        enc.encode(JSON.stringify({ model, contents: [{ role: "user", parts: [{ text: "hi" }] }], ...(generationConfig === undefined ? {} : { generationConfig }) })),
        { isCodeAssist: false },
      );
      expect(res.kind).toBe("ok");
      return res.kind === "ok" ? (res.json.generation_config as Record<string, unknown>) : {};
    };

    test("asks for summaries with no generationConfig and no thinkingConfig, and sends no level", () => {
      expect(gen(undefined)).toEqual({ thinking_summaries: "auto" });
      expect(gen({ temperature: 0.5 })).toEqual({ temperature: 0.5, thinking_summaries: "auto" });
    });

    test("includeThoughts true with no level asks for summaries and sends no level", () => {
      expect(gen({ thinkingConfig: { includeThoughts: true } })).toEqual({ thinking_summaries: "auto" });
      expect(gen({ thinkingConfig: { includeThoughts: true, thinkingBudget: -1 } })).toEqual({ thinking_summaries: "auto" });
    });

    test("includeThoughts false turns summaries off", () => {
      expect(gen({ thinkingConfig: { includeThoughts: false } })).toEqual({ thinking_summaries: "none" });
      expect(gen({ thinkingConfig: { include_thoughts: false, thinkingLevel: "low" } })).toEqual({ thinking_level: "low", thinking_summaries: "none" });
    });

    test("passes the level from the body or the model suffix through, and the body level may be one the model list names", () => {
      expect(gen({ thinkingConfig: { includeThoughts: true, thinkingLevel: "medium" } })).toEqual({ thinking_level: "medium", thinking_summaries: "auto" });
      expect(gen({ thinkingConfig: { thinkingLevel: "xhigh" } })).toEqual({ thinking_level: "xhigh", thinking_summaries: "auto" });
      expect(gen(undefined, "gemini-4-neon-low")).toEqual({ thinking_level: "low", thinking_summaries: "auto" });
      expect(gen({ thinkingConfig: { thinkingLevel: "not a level!" } })).toEqual({ thinking_summaries: "auto" });
    });

    test("the model list carries the effort levels of each model from reasoning_options", () => {
      const mapped = mapModelsDevGoogleCatalog({
        google: {
          models: {
            "gemini-4-neon": { tool_call: true, reasoning_options: [{ type: "effort", values: ["low", "high", null] }] },
            "gemini-4-plain": { tool_call: true, reasoning_options: [{ type: "toggle" }] },
          },
        },
      });
      const byName = Object.fromEntries((mapped?.models ?? []).map((m) => [m.name as string, m]));
      expect(byName["models/gemini-4-neon"]?.aisThinkingLevels).toEqual(["low", "high"]);
      expect(byName["models/gemini-4-plain"]?.aisThinkingLevels).toBeUndefined();
    });
  });

  test("translateToInteractionsRequest converts Code Assist envelope with text, thought, tool calls, tool results, media, and thinking level", () => {
    const body = enc.encode(JSON.stringify({
      project: "ignored-project",
      model: "gemini-4-hydrogen-high",
      request: {
        systemInstruction: { parts: [{ text: "Be concise." }] },
        contents: [
          {
            role: "user",
            parts: [
              { text: "Check weather" },
              { inlineData: { mimeType: "image/png", data: "aGVsbG8=" } },
            ],
          },
          {
            role: "model",
            parts: [
              { thought: true, text: "Need tool", thoughtSignature: "sig-thought-1" },
              { functionCall: { name: "get_weather", args: { city: "Bangkok" } } },
            ],
          },
          {
            role: "user",
            parts: [
              { functionResponse: { name: "get_weather", response: { tempC: 32 } } },
            ],
          },
        ],
        tools: [{ functionDeclarations: [{ name: "get_weather", description: "Get weather", parameters: { type: "object" } }] }],
        toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_weather"] } },
        generationConfig: { maxOutputTokens: 4096, temperature: 0.7, topP: 0.9, topK: 40 },
        safetySettings: [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" }],
      },
    }));

    const res = translateToInteractionsRequest(body, { isCodeAssist: true });
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") return;
    expect(res.model).toBe("gemini-4-hydrogen");
    expect(res.json.model).toBe("gemini-4-hydrogen");
    expect(res.json.stream).toBe(true);
    expect(res.json.store).toBe(false);
    expect(res.json.system_instruction).toBe("Be concise.");
    expect(res.json.tools).toEqual([{ type: "function", name: "get_weather", description: "Get weather", parameters: { type: "object" } }]);
    expect(res.json.generation_config).toEqual({
      max_output_tokens: 4096,
      temperature: 0.7,
      top_p: 0.9,
      thinking_level: "high",
      thinking_summaries: "auto",
      tool_choice: { allowed_tools: { mode: "any", tools: ["get_weather"] } },
    });
    expect(res.json.safety_settings).toEqual([{ type: "harassment", threshold: "block_none" }]);
    expect(res.json.input).toEqual([
      {
        type: "user_input",
        content: [
          { type: "text", text: "Check weather" },
          { type: "image", data: "aGVsbG8=", mime_type: "image/png" },
        ],
      },
      { type: "thought", signature: "sig-thought-1", summary: [{ type: "text", text: "Need tool" }] },
      { type: "function_call", id: "call_1", name: "get_weather", arguments: { city: "Bangkok" } },
      { type: "function_result", call_id: "call_1", name: "get_weather", result: JSON.stringify({ tempC: 32 }), is_error: false },
    ]);
  });

  test("translateToInteractionsRequest sends Code Assist int64 schema strings as numbers (maxItems \"5\" broke every Antigravity turn)", () => {
    const steps = { type: "ARRAY", minItems: "1", maxItems: "20", items: { type: "OBJECT", properties: { title: { type: "STRING", maxLength: "80", enum: ["5"] } } } };
    const body = enc.encode(JSON.stringify({
      model: "gemini-4-neon",
      request: {
        contents: [{ role: "user", parts: [{ text: "Plan" }] }],
        tools: [{ functionDeclarations: [{ name: "update_plan", parameters: { type: "OBJECT", properties: { steps, maxItems: { type: "string", default: "7" } }, required: ["steps"] } }] }],
      },
    }));
    const res = translateToInteractionsRequest(body, { isCodeAssist: true });
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") return;
    expect(res.json.tools).toEqual([{
      type: "function",
      name: "update_plan",
      parameters: {
        type: "object",
        properties: {
          steps: { type: "array", minItems: 1, maxItems: 20, items: { type: "object", properties: { title: { type: "string", maxLength: 80, enum: ["5"] } } } },
          maxItems: { type: "string", default: "7" },
        },
        required: ["steps"],
      },
    }]);
  });

  test("toJsonSchema keeps JSON Schema input and non-numeric strings unchanged", () => {
    const schema = { type: ["string", "NULL"], maxItems: 3, minLength: "abc", anyOf: [{ type: "INTEGER", maxProperties: "2" }] };
    expect(toJsonSchema(schema)).toEqual({ type: ["string", "null"], maxItems: 3, minLength: "abc", anyOf: [{ type: "integer", maxProperties: 2 }] });
  });

  test("translateToInteractionsRequest adds skip_thought_signature_validator when functionCall has no prior thought signature and refuses hosted tools / fileData", () => {
    const fcOnly = enc.encode(JSON.stringify({
      contents: [{ role: "model", parts: [{ functionCall: { id: "c1", name: "fn", args: {} } }] }],
    }));
    const ok = translateToInteractionsRequest(fcOnly, { isCodeAssist: false, model: "gemini-4-neon" });
    expect(ok.kind).toBe("ok");
    if (ok.kind === "ok") {
      expect(ok.json.input).toEqual([
        { type: "function_call", id: "c1", name: "fn", arguments: {}, signature: "skip_thought_signature_validator" },
      ]);
    }

    const hosted = enc.encode(JSON.stringify({ contents: [], tools: [{ googleSearch: {} }] }));
    const hostedRes = translateToInteractionsRequest(hosted, { isCodeAssist: false, model: "gemini-4-neon" });
    expect(hostedRes.kind).toBe("refuse");
    if (hostedRes.kind === "refuse") expect(hostedRes.refuse.status).toBe(400);

    const fileRef = enc.encode(JSON.stringify({ contents: [{ role: "user", parts: [{ fileData: { fileUri: "files/abc" } }] }] }));
    const fileRes = translateToInteractionsRequest(fileRef, { isCodeAssist: false, model: "gemini-4-neon" });
    expect(fileRes.kind).toBe("refuse");
    if (fileRes.kind === "refuse") expect(fileRes.refuse.status).toBe(403);
  });

  test("translateInteractionsResponse translates text, thinking, function calls, usage, and requires_continuation hops", async () => {
    const hop1 = sseResponse([
      { event_type: "interaction.created", interaction: { id: "int-1" } },
      { event_type: "step.start", index: 0, step: { type: "thought" } },
      { event_type: "step.delta", index: 0, delta: { type: "thought_summary", text: "Thinking..." } },
      { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "tsig-1" } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { type: "model_output" } },
      { event_type: "step.delta", index: 1, delta: { type: "text", text: "Hello " } },
      { event_type: "step.stop", index: 1 },
      {
        event_type: "interaction.completed",
        interaction: {
          id: "int-1",
          status: "requires_continuation",
          continuation_token: "cont-tok-1",
          usage: { total_input_tokens: 100, total_cached_tokens: 20, total_output_tokens: 10, total_thought_tokens: 30 },
        },
      },
    ]);

    const hop2 = sseResponse([
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "world!" } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { type: "function_call", id: "fc-1", name: "lookup" } },
      { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: "{\"q\":" } },
      { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: "\"test\"}" } },
      { event_type: "step.delta", index: 1, delta: { type: "thought_signature", signature: "fc-sig-1" } },
      { event_type: "step.stop", index: 1 },
      {
        event_type: "interaction.completed",
        interaction: {
          id: "int-2",
          status: "requires_action",
          usage: { total_input_tokens: 100, total_cached_tokens: 20, total_output_tokens: 15, total_thought_tokens: 5 },
        },
      },
    ]);

    const tokensSeen: string[] = [];
    const out = await translateInteractionsResponse(hop1, {
      isCodeAssist: true,
      frame: "sse",
      model: "gemini-4-hydrogen",
      retryContinuation: async (tok) => {
        tokensSeen.push(tok);
        return hop2;
      },
    });
    expect(out.status).toBe(200);
    const text = await out.text();
    expect(tokensSeen).toEqual(["cont-tok-1"]);

    const frames = text
      .split("\n\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)) as { response: Record<string, unknown> });

    expect(frames.length).toBeGreaterThanOrEqual(5);
    const parts = frames.flatMap((f) => {
      const c = (f.response.candidates as Array<{ content?: { parts?: unknown[] } }> | undefined)?.[0];
      return c?.content?.parts ?? [];
    });
    expect(parts).toContainEqual({ thought: true, text: "Thinking..." });
    expect(parts).toContainEqual({ thought: true, text: "", thoughtSignature: "tsig-1" });
    expect(parts).toContainEqual({ text: "Hello " });
    expect(parts).toContainEqual({ text: "world!" });
    expect(parts).toContainEqual({ functionCall: { id: "fc-1", name: "lookup", args: { q: "test" } }, thoughtSignature: "fc-sig-1" });

    const last = frames[frames.length - 1]!.response;
    expect((last.candidates as Array<{ finishReason?: string }>)[0]?.finishReason).toBe("STOP");
    expect(last.usageMetadata).toEqual({
      promptTokenCount: 100,
      cachedContentTokenCount: 20,
      candidatesTokenCount: 25,
      thoughtsTokenCount: 35,
      totalTokenCount: 160,
    });
  });

  test("classifyGeminiError handles Interactions API QuotaFailure and 402/403 ineligible plan", () => {
    const nowMs = 1_700_000_000_000;
    const monthly429 = enc.encode(JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateInteractionsPer30Days" }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "3600s" },
        ],
      },
    }));
    const classified = classifyGeminiError(429, monthly429, nowMs);
    expect(classified.kind).toBe("quota");
    if (classified.kind === "quota") {
      expect(classified.retryAfterSec).toBe(3600);
      expect(classified.resetAtSec).toBe(Math.ceil(nowMs / 1000 + 3600));
    }

    const shortRate429 = enc.encode(JSON.stringify({
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "15s" }],
      },
    }));
    expect(classifyGeminiError(429, shortRate429, nowMs)).toEqual({ kind: "rate", retryAfterSec: 15 });

    expect(classifyGeminiError(402, enc.encode("{}"), nowMs)).toEqual({ kind: "suspended" });
    expect(classifyGeminiError(403, enc.encode(JSON.stringify({
      error: { code: 403, message: "Account is not eligible for Google AI Ultra per-user quota" },
    })), nowMs)).toEqual({ kind: "suspended" });
  });

  test("fetchGeminiUsage short-circuits google-ai-plan without network calls", async () => {
    let called = false;
    const usage = await fetchGeminiUsage(
      { identity: "ultra-1", accessToken: "tok", geminiRoute: "google-ai-plan" },
      (async () => { called = true; return new Response(""); }) as unknown as typeof fetch,
      () => 1_700_000_000_000,
    );
    expect(called).toBe(false);
    expect(usage.status).toBe("unavailable");
    expect(usage.quotaUnknown).toBe(true);
    expect(usage.error).toContain("Google AI Ultra");
    expect(usage.windows).toEqual([]);
  });
});

describe("Gateway route-aware pool routing for mixed Antigravity + Google AI Ultra pool", () => {
  async function makeTestGateway(routes: Record<string, "antigravity" | "google-ai-plan">, target: GatewayApp["target"], fetchImpl: typeof fetch) {
    const store = new MemoryGatewayStore();
    const appRow: GatewayApp = {
      name: "gemini-app",
      owner: "o",
      namespace: "agents", consumer: "agents",
      provider: "gemini",
      style: "gemini",
      target,
      state: "active",
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const issued = generateToken();
    await store.putApp(appRow);
    await store.addToken({ app: appRow.name, prefix: issued.prefix, hash: issued.hash, createdAt: "2026-12-01T00:00:00.000Z" });
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
    const deps: GatewayDeps = {
      store,
      ledger,
      creds: {
        get: async (_provider, identity) => ({
          identity,
          accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
          geminiRoute: routes[identity] ?? "antigravity",
          ...(routes[identity] === "google-ai-plan" ? {} : { projectId: `proj-${identity}` }),
        }),
        refreshAfter401: async (_provider, identity) => ({
          identity,
          accessToken: `tok-${identity}-new-SYNTHETIC_FIXTURE`,
          geminiRoute: routes[identity] ?? "antigravity",
          ...(routes[identity] === "google-ai-plan" ? {} : { projectId: `proj-${identity}` }),
        }),
        geminiRouteOf: async (identity) => routes[identity] ?? "antigravity",
      },
      usageFor: async (_provider, identity) =>
        routes[identity] === "google-ai-plan"
          ? { status: "unavailable", windows: [], quotaUnknown: true, error: "Google AI Ultra quota unknown", capturedAt: "2026-12-01T00:00:00.000Z" }
          : { status: "live", windows: [{ label: "five-hour", utilization: 20 }], capturedAt: "2026-12-01T00:00:00.000Z" },
      poolMembers: async () => Object.keys(routes),
      fetch: fetchImpl,
      now: () => new Date("2026-12-12T00:00:00.000Z"),
      metrics: noopMetrics,
      log: () => undefined,
    };
    return { hono: createGatewayApp(deps), token: issued.token };
  }

  test("a pool app with a route takes only the members of that route (owner decision 13 Dec 2026)", async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    const reply = (async (url: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(url), auth: h.get("authorization") ?? "" });
      return String(url).includes("interactions")
        ? sseResponse([
          { event_type: "step.start", index: 0, step: { type: "model_output" } },
          { event_type: "step.delta", index: 0, delta: { type: "text", text: "ok" } },
          { event_type: "step.stop", index: 0 },
          { event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 1, total_output_tokens: 1 } } },
        ])
        : sseResponse([{ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] } }]);
    }) as unknown as typeof fetch;
    const routes = { "ultra-1": "google-ai-plan", "ag-1": "antigravity" } as const;
    // An Ultra model on the Antigravity pool goes to the Antigravity member, never to the Ultra one.
    const agy = await makeTestGateway(routes, { kind: "pool", route: "antigravity" }, reply);
    const r1 = await agy.hono.request("/gemini-app/v1internal:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { authorization: `Bearer ${agy.token}`, "content-type": "application/json", "user-agent": "antigravity/cli/1.5.20 (SYNTHETIC)" },
      body: JSON.stringify({ project: "old", model: "gemini-4-neon", request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] } }),
    });
    expect(r1.status).toBe(200);
    await r1.text();
    expect(seen.map((s) => s.auth)).toEqual(["Bearer tok-ag-1-SYNTHETIC_FIXTURE"]);
    // The public call OpenCode makes (key in x-goog-api-key) on the Ultra pool goes to the Ultra member through the Interactions API.
    seen.length = 0;
    const ultra = await makeTestGateway(routes, { kind: "pool", route: "google-ai-plan" }, reply);
    const r2 = await ultra.hono.request("/gemini-app/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { "x-goog-api-key": ultra.token, "content-type": "application/json", "user-agent": "opencode/2.5.1" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    expect(r2.status).toBe(200);
    await r2.text();
    expect(seen.map((s) => s.auth)).toEqual(["Bearer tok-ultra-1-SYNTHETIC_FIXTURE"]);
    expect(seen[0]!.url).toContain("interactions");
    // A request the Ultra route cannot serve gets the member's clear 501, not an empty-pool error, and nothing is sent upstream.
    seen.length = 0;
    const r3 = await ultra.hono.request("/gemini-app/v1beta/models/gemini-4-neon:countTokens", {
      method: "POST",
      headers: { "x-goog-api-key": ultra.token, "content-type": "application/json", "user-agent": "opencode/2.5.1" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    expect(r3.status).toBe(501);
    expect(await r3.text()).toContain("Google AI Ultra");
    expect(seen).toEqual([]);
  });

  test("non-generation RPCs and countTokens route only to antigravity members on a route-less pool", async () => {
    const seenAuth: string[] = [];
    const { hono, token } = await makeTestGateway(
      { "ultra-1": "google-ai-plan", "ag-1": "antigravity" },
      { kind: "pool" },
      (async (_url: string | URL | Request, init?: RequestInit) => {
        seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
        return new Response(JSON.stringify({ cloudaicompanionProject: "proj-ag-1" }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    );

    // loadCodeAssist -> only ag-1
    const r1 = await hono.request("/gemini-app/v1internal:loadCodeAssist", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "antigravity/cli/1.5.20 (SYNTHETIC)" },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    });
    expect(r1.status).toBe(200);
    expect(seenAuth).toEqual(["Bearer tok-ag-1-SYNTHETIC_FIXTURE"]);

    // v1internal:countTokens -> only ag-1
    seenAuth.length = 0;
    const r2 = await hono.request("/gemini-app/v1internal:countTokens", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "antigravity/cli/1.5.20 (SYNTHETIC)" },
      body: JSON.stringify({ request: { model: "models/gemini-4-hydrogen", contents: [{ role: "user", parts: [{ text: "hi" }] }] } }),
    });
    expect(r2.status).toBe(200);
    expect(seenAuth).toEqual(["Bearer tok-ag-1-SYNTHETIC_FIXTURE"]);
  });

  test("pinned google-ai-plan member refuses loadCodeAssist and countTokens with 501, serves Interactions API, and enumerates models dynamically from models.dev without auth", async () => {
    const requests: Array<{ url: string; method: string; headers: Headers; body: string }> = [];
    const upstreamCatalog = {
      google: {
        models: {
          "gemini-4-hydrogen": {
            name: "Gemini 4 Hydrogen",
            tool_call: true,
            modalities: { input: ["text"], output: ["text"] },
            limit: { context: 1_048_576, output: 65_536 },
          },
          "gemini-5-future": {
            name: "Gemini 5 Future",
            tool_call: true,
            modalities: { input: ["text"], output: ["text"] },
          },
          "gemini-embedding-001": {
            name: "Gemini Embedding",
            tool_call: false,
            modalities: { input: ["text"], output: ["text"] },
          },
        },
      },
    };
    const { hono, token } = await makeTestGateway(
      { "ultra-1": "google-ai-plan" },
      { kind: "pin", identity: "ultra-1" },
      (async (url: string | URL | Request, init?: RequestInit) => {
        const bodyText = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body ?? "");
        requests.push({ url: String(url), method: init?.method ?? "GET", headers: new Headers(init?.headers), body: bodyText });
        if (String(url) === MODELS_DEV_CATALOG_URL) {
          return new Response(JSON.stringify(upstreamCatalog), { status: 200, headers: { "content-type": "application/json" } });
        }
        return sseResponse([
          { event_type: "step.start", index: 0, step: { type: "model_output" } },
          { event_type: "step.delta", index: 0, delta: { type: "text", text: "Ultra reply" } },
          { event_type: "step.stop", index: 0 },
          { event_type: "interaction.completed", interaction: { status: "completed", usage: { total_input_tokens: 12, total_output_tokens: 4 } } },
        ]);
      }) as unknown as typeof fetch,
    );

    // v1internal on a google-ai-plan pin is refused as protocol switch (403 official_cli_required) with zero upstream calls.
    const refusedRpc = await hono.request("/gemini-app/v1internal:loadCodeAssist", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "opencode/2.5.1" },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    });
    expect(refusedRpc.status).toBe(403);
    expect(requests.length).toBe(0);

    const refusedCount = await hono.request("/gemini-app/v1beta/models/gemini-4-neon:countTokens", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "opencode/2.5.1" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    });
    expect(refusedCount.status).toBe(501);
    expect(requests.length).toBe(0);

    const okGen = await hono.request("/gemini-app/v1beta/models/gemini-5-future-high:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "opencode/2.5.1" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "Hello Ultra" }] }],
      }),
    });
    expect(okGen.status).toBe(200);
    expect(requests.length).toBe(1);
    expect(requests[0]!.url).toBe(GEMINI_INTERACTIONS_URL);
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer tok-ultra-1-SYNTHETIC_FIXTURE");
    expect(requests[0]!.headers.get("user-agent")).toBe("opencode/2.5.1");
    expect(requests[0]!.headers.get("dpop")).toBeNull();
    expect(requests[0]!.headers.get("x-goog-api-key")).toBeNull();

    const bodyText = await okGen.text();
    expect(bodyText).toContain("Ultra reply");
    expect(bodyText).toContain('"promptTokenCount":12');

    // GET /v1beta/models dynamically fetches https://models.dev/api.json without any auth headers.
    const listRes = await hono.request("/gemini-app/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, "x-goog-api-key": token },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { models: Array<{ name: string; version: string }> };
    // Banned gemini-4-hydrogen is filtered out of GET /models even when present in upstream catalog.
    expect(listJson.models.map((m) => m.name)).toEqual(["models/gemini-5-future"]);
    expect(requests.length).toBe(2);
    expect(requests[1]!.url).toBe(MODELS_DEV_CATALOG_URL);
    expect(requests[1]!.method).toBe("GET");
    expect(requests[1]!.headers.get("authorization")).toBeNull();
    expect(requests[1]!.headers.get("x-goog-api-key")).toBeNull();
    expect(requests[1]!.headers.get("accept")).toBe("application/json");
    expect(requests[1]!.headers.get("user-agent")).toBe(GEMINI_INTERACTIONS_USER_AGENT);
  });

  test("google-ai-plan pool GET /v1beta/models fetches models.dev once across multiple members, omits auth, and never queries antigravity members", async () => {
    const seen: Array<{ url: string; auth: string | null; apiKey: string | null }> = [];
    const { hono, token } = await makeTestGateway(
      { "ultra-1": "google-ai-plan", "ultra-2": "google-ai-plan", "ag-1": "antigravity" },
      { kind: "pool", route: "google-ai-plan" },
      (async (url: string | URL | Request, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        seen.push({ url: String(url), auth: h.get("authorization"), apiKey: h.get("x-goog-api-key") });
        return new Response(
          JSON.stringify({
            google: {
              models: {
                "gemini-5-ultra": {
                  name: "Gemini 5 Ultra",
                  tool_call: true,
                  modalities: { input: ["text"], output: ["text"] },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch,
    );

    const res = await hono.request("/gemini-app/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, "x-goog-api-key": token },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { models: Array<{ name: string; version: string }> };
    expect(json.models.map((m) => m.name)).toEqual(["models/gemini-5-ultra"]);
    expect(seen).toEqual([{ url: MODELS_DEV_CATALOG_URL, auth: null, apiKey: null }]);

    // A second request within the fresh TTL hits the shared cache without fetching again.
    const res2 = await hono.request("/gemini-app/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res2.status).toBe(200);
    expect(seen.length).toBe(1);
  });
});
