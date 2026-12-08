import { afterEach, describe, expect, test } from "bun:test";
import { createGatewayApp } from "../../src/gateway/app.ts";
import { CredentialCache, GatewayCredentialError, loadRegistryFor } from "../../src/gateway/credentials.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { adapterFor } from "../../src/gateway/providers/index.ts";
import {
  DEFAULT_LOCAL_LLM_CONTEXT_LIMIT,
  DEFAULT_LOCAL_LLM_OUTPUT_LIMIT,
  DEFAULT_LOCALLLM_MODEL,
  DEFAULT_LOCALLLM_MODELS,
  LOCALLLM_CLUSTER_IDENTITY,
  LOCALLLM_PROVIDER,
  localLlmBase,
  localLlmContextLimit,
  localLlmEnabled,
  localLlmModels,
  localLlmOutputLimit,
} from "../../src/gateway/providers/localllm.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { estimateCost } from "../../src/gateway/usage.ts";
import { estimateChatModelTokenCost } from "../../src/identities/model-pricing.ts";
import { buildPricingResponse } from "../../src/server/pricing.ts";

const UPSTREAM = "http://local-llm.example.invalid:8080/v1";

const savedUrl = process.env.AIS_LOCAL_LLM_URL;
const savedModels = process.env.AIS_LOCAL_LLM_MODELS;

afterEach(() => {
  if (savedUrl === undefined) delete process.env.AIS_LOCAL_LLM_URL;
  else process.env.AIS_LOCAL_LLM_URL = savedUrl;
  if (savedModels === undefined) delete process.env.AIS_LOCAL_LLM_MODELS;
  else process.env.AIS_LOCAL_LLM_MODELS = savedModels;
});

describe("localllm provider configuration", () => {
  test("localLlmBase trims trailing slashes and localLlmEnabled reflects presence", () => {
    expect(localLlmBase({})).toBe("");
    expect(localLlmEnabled({})).toBe(false);
    expect(localLlmBase({ AIS_LOCAL_LLM_URL: "  " })).toBe("");
    expect(localLlmEnabled({ AIS_LOCAL_LLM_URL: "  " })).toBe(false);
    expect(localLlmBase({ AIS_LOCAL_LLM_URL: `${UPSTREAM}///` })).toBe(UPSTREAM);
    expect(localLlmEnabled({ AIS_LOCAL_LLM_URL: UPSTREAM })).toBe(true);
  });

  test("localLlmModels falls back to default and parses comma-separated id and id=Label entries", () => {
    expect(localLlmModels({})).toEqual(DEFAULT_LOCALLLM_MODELS);
    expect(DEFAULT_LOCALLLM_MODEL).toBe("qwen3.5-9b-abliterated");
    expect(DEFAULT_LOCALLLM_MODELS).toEqual([
      { id: "qwen3.5-9b-abliterated", name: "Qwen 3.5 9B Abliterated", contextLimit: 49152, outputLimit: 8192, multimodal: true },
      { id: "qwen3-14b-abliterated", name: "Qwen 3 14B Abliterated", contextLimit: 24576, outputLimit: 8192, multimodal: false },
      { id: "qwen4-35b-a3b-uncensored", name: "Qwen 4 35B-A3B Uncensored", contextLimit: 65536, outputLimit: 8192, multimodal: true },
      { id: "qwen4-35b-a3b-abliterated", name: "Qwen 4 35B-A3B Abliterated", contextLimit: 65536, outputLimit: 8192, multimodal: true },
    ]);
    expect(localLlmModels({ AIS_LOCAL_LLM_MODELS: "  " })).toEqual(DEFAULT_LOCALLLM_MODELS);
    expect(localLlmModels({ AIS_LOCAL_LLM_MODELS: "model-a=Model A, model-b, model-a=Duplicate" })).toEqual([
      { id: "model-a", name: "Model A" },
      { id: "model-b", name: "model-b" },
    ]);
  });

  test("localLlmContextLimit and localLlmOutputLimit default and honour positive integer env overrides", () => {
    expect(DEFAULT_LOCAL_LLM_CONTEXT_LIMIT).toBe(49152);
    expect(DEFAULT_LOCAL_LLM_OUTPUT_LIMIT).toBe(8192);
    expect(localLlmContextLimit({})).toBe(49152);
    expect(localLlmOutputLimit({})).toBe(8192);
    expect(localLlmContextLimit({ AIS_LOCAL_LLM_CTX_SIZE: " 65536 " })).toBe(65536);
    expect(localLlmOutputLimit({ AIS_LOCAL_LLM_OUTPUT_LIMIT: "16384" })).toBe(16384);
    for (const bad of ["", "  ", "0", "-100", "4096.5", "32k", "abc"]) {
      expect(localLlmContextLimit({ AIS_LOCAL_LLM_CTX_SIZE: bad })).toBe(49152);
      expect(localLlmOutputLimit({ AIS_LOCAL_LLM_OUTPUT_LIMIT: bad })).toBe(8192);
    }
  });

  test("adapter is OpenAI-compatible, sends no upstream auth headers, and is not refreshable", () => {
    process.env.AIS_LOCAL_LLM_URL = `${UPSTREAM}/`;
    const adapter = adapterFor(LOCALLLM_PROVIDER);
    expect(adapter.upstreamBase("openai")).toBe(UPSTREAM);
    expect(adapter.authHeaders({ identity: "cluster", accessToken: "" }, new Headers())).toEqual({});
    expect(adapter.refreshable).toBe(false);
    expect(adapter.usageStyle("openai")).toBe("openai-chat");
    expect(adapter.usageStyle("openai", "/chat/completions")).toBe("openai-chat");
    expect(adapter.usageStyle("openai", "/responses")).toBe("openai-responses");
  });
});

describe("localllm registry and credentials", () => {
  test("returns empty registry and dead credential when AIS_LOCAL_LLM_URL is unset", async () => {
    delete process.env.AIS_LOCAL_LLM_URL;
    expect(await loadRegistryFor(LOCALLLM_PROVIDER)).toEqual({ version: 1, identities: [] });
    const cache = new CredentialCache();
    expect(await cache.loggedOut(LOCALLLM_PROVIDER, LOCALLLM_CLUSTER_IDENTITY)).toBe(true);
    await expect(cache.get(LOCALLLM_PROVIDER, LOCALLLM_CLUSTER_IDENTITY)).rejects.toBeInstanceOf(GatewayCredentialError);
  });

  test("returns synthetic cluster identity and static empty credential when AIS_LOCAL_LLM_URL is set", async () => {
    process.env.AIS_LOCAL_LLM_URL = UPSTREAM;
    expect(await loadRegistryFor(LOCALLLM_PROVIDER)).toEqual({
      version: 1,
      identities: [{ name: LOCALLLM_CLUSTER_IDENTITY, label: "Cluster", configDir: "" }],
    });
    const cache = new CredentialCache();
    expect(await cache.loggedOut(LOCALLLM_PROVIDER, LOCALLLM_CLUSTER_IDENTITY)).toBe(false);
    expect(await cache.get(LOCALLLM_PROVIDER, LOCALLLM_CLUSTER_IDENTITY)).toEqual({
      identity: LOCALLLM_CLUSTER_IDENTITY,
      accessToken: "",
    });
  });
});

describe("localllm pricing", () => {
  test("prices localllm requests and default model at $0", () => {
    expect(estimateCost(LOCALLLM_PROVIDER, { model: DEFAULT_LOCALLLM_MODEL, inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(0);
    expect(estimateCost(LOCALLLM_PROVIDER, { model: "custom-local-model", inputTokens: 10_000, outputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(0);
    expect(estimateChatModelTokenCost(DEFAULT_LOCALLLM_MODEL, 100_000, 50_000, 0, 0)).toBe(0);
    expect(estimateChatModelTokenCost("qwen4-35b-a3b-uncensored", 100_000, 50_000, 0, 0)).toBe(0);
    expect(estimateChatModelTokenCost("qwen4-35b-a3b-abliterated", 100_000, 50_000, 0, 0)).toBe(0);
    const pricing = buildPricingResponse({ fetchedAt: 0, prices: {} }, [{ provider: LOCALLLM_PROVIDER, model: "custom-local-model" }]);
    const row = pricing.models.find((m) => m.provider === LOCALLLM_PROVIDER && m.model === "custom-local-model");
    expect(row).toMatchObject({
      provider: LOCALLLM_PROVIDER,
      model: "custom-local-model",
      inputPer1M: 0,
      outputPer1M: 0,
      cacheReadPer1M: 0,
      cacheWritePer1M: 0,
      source: "fallback",
    });
  });
});

describe("localllm proxy routing", () => {
  test("forwards chat completions, responses and models to AIS_LOCAL_LLM_URL without gateway auth headers and records $0 cost", async () => {
    process.env.AIS_LOCAL_LLM_URL = UPSTREAM;
    const store = new MemoryGatewayStore();
    await store.putApp({
      name: "agents-localllm",
      owner: "test",
      namespace: "agents",
      provider: LOCALLLM_PROVIDER,
      style: "openai",
      target: { kind: "pool" },
      state: "active",
      createdAt: "2026-12-08T00:00:00.000Z",
    });
    const minted = generateToken();
    await store.addToken({
      app: "agents-localllm",
      prefix: minted.prefix,
      hash: minted.hash,
      createdAt: "2026-12-08T00:00:00.000Z",
    });

    const seen: Array<{ url: string; auth: string | null; method: string }> = [];
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 60_000 });
    const creds = new CredentialCache();
    const app = createGatewayApp({
      store,
      ledger,
      creds,
      usageFor: async () => undefined,
      poolMembers: async () => [LOCALLLM_CLUSTER_IDENTITY],
      now: () => new Date("2026-12-08T00:00:00.000Z"),
      metrics: noopMetrics,
      log: () => undefined,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        seen.push({ url, auth: headers.get("authorization"), method: init?.method ?? "GET" });
        if (url.endsWith("/models")) {
          return Response.json({ object: "list", data: [{ id: DEFAULT_LOCALLLM_MODEL, object: "model" }] });
        }
        if (url.endsWith("/responses")) {
          return Response.json({
            id: "resp_1",
            model: DEFAULT_LOCALLLM_MODEL,
            status: "completed",
            usage: { input_tokens: 120, output_tokens: 45 },
          });
        }
        return Response.json({
          id: "chatcmpl_1",
          model: DEFAULT_LOCALLLM_MODEL,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 200, completion_tokens: 80 },
        });
      }) as typeof fetch,
    });

    const auth = { authorization: `Bearer ${minted.token}`, "content-type": "application/json" };

    const chatRes = await app.request("http://gw.example.test/agents-localllm/chat/completions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: DEFAULT_LOCALLLM_MODEL, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chatRes.status).toBe(200);
    await chatRes.json();

    const respRes = await app.request("http://gw.example.test/agents-localllm/responses", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: DEFAULT_LOCALLLM_MODEL, input: "hi" }),
    });
    expect(respRes.status).toBe(200);
    await respRes.json();

    const modelsRes = await app.request("http://gw.example.test/agents-localllm/models", {
      method: "GET",
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    expect(modelsJson.data.map((m) => m.id)).toEqual([DEFAULT_LOCALLLM_MODEL]);

    expect(seen).toEqual([
      { url: `${UPSTREAM}/chat/completions`, auth: null, method: "POST" },
      { url: `${UPSTREAM}/responses`, auth: null, method: "POST" },
      { url: `${UPSTREAM}/models`, auth: null, method: "GET" },
    ]);

    await ledger.flush();
    const rows = await store.usageByModel(new Date(0));
    const chatRow = rows.find((r) => r.provider === LOCALLLM_PROVIDER && r.model === DEFAULT_LOCALLLM_MODEL);
    expect(chatRow).toBeDefined();
    expect(chatRow!.inputTokens).toBe(320);
    expect(chatRow!.outputTokens).toBe(125);
    expect(chatRow!.estCostUsd).toBe(0);
    expect(chatRow!.unpricedRequests).toBe(0);
  });
});
