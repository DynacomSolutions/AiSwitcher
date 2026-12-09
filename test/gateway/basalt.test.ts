import { afterEach, describe, expect, test } from "bun:test";
import { createGatewayApp } from "../../src/gateway/app.ts";
import { CredentialCache, GatewayCredentialError, loadRegistryFor } from "../../src/gateway/credentials.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { adapterFor } from "../../src/gateway/providers/index.ts";
import {
  BASALT_CLUSTER_IDENTITY,
  BASALT_PROVIDER,
  DEFAULT_BASALT_CONTEXT_LIMIT,
  DEFAULT_BASALT_MODEL,
  DEFAULT_BASALT_MODELS,
  DEFAULT_BASALT_OUTPUT_LIMIT,
  DEFAULT_BASALT_UPSTREAM,
  basaltBase,
  basaltContextLimit,
  basaltEnabled,
  basaltModels,
  basaltOutputLimit,
} from "../../src/gateway/providers/basalt.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { estimateCost } from "../../src/gateway/usage.ts";
import { estimateChatModelTokenCost } from "../../src/identities/model-pricing.ts";
import { buildPricingResponse } from "../../src/server/pricing.ts";

const UPSTREAM = "http://basalt.example.invalid:8080/v1";

const savedUpstream = process.env.AIS_BASALT_UPSTREAM;
const savedModels = process.env.AIS_BASALT_MODELS;

afterEach(() => {
  if (savedUpstream === undefined) delete process.env.AIS_BASALT_UPSTREAM;
  else process.env.AIS_BASALT_UPSTREAM = savedUpstream;
  if (savedModels === undefined) delete process.env.AIS_BASALT_MODELS;
  else process.env.AIS_BASALT_MODELS = savedModels;
});

describe("basalt provider configuration", () => {
  test("basaltBase defaults to cluster service with /v1, honours override, and disables on explicit empty", () => {
    expect(DEFAULT_BASALT_UPSTREAM).toBe("http://local-llm-basalt.local-llm.svc.cluster.local:8080");
    expect(basaltBase({})).toBe("http://local-llm-basalt.local-llm.svc.cluster.local:8080/v1");
    expect(basaltEnabled({})).toBe(true);
    expect(basaltBase({ AIS_BASALT_UPSTREAM: "" })).toBe("");
    expect(basaltEnabled({ AIS_BASALT_UPSTREAM: "" })).toBe(false);
    expect(basaltBase({ AIS_BASALT_UPSTREAM: "  " })).toBe("");
    expect(basaltEnabled({ AIS_BASALT_UPSTREAM: "  " })).toBe(false);
    expect(basaltBase({ AIS_BASALT_UPSTREAM: "http://basalt.example.invalid:8080///" })).toBe(UPSTREAM);
    expect(basaltBase({ AIS_BASALT_UPSTREAM: `${UPSTREAM}///` })).toBe(UPSTREAM);
    expect(basaltEnabled({ AIS_BASALT_UPSTREAM: UPSTREAM })).toBe(true);
  });

  test("basaltModels defaults to the two Qwen 4 35B-A3B models and parses comma-separated overrides", () => {
    expect(basaltModels({})).toEqual(DEFAULT_BASALT_MODELS);
    expect(DEFAULT_BASALT_MODEL).toBe("qwen4-35b-a3b-uncensored");
    expect(DEFAULT_BASALT_MODELS).toEqual([
      { id: "qwen4-35b-a3b-uncensored", name: "Qwen 4 35B-A3B Uncensored", contextLimit: 65536, outputLimit: 8192, multimodal: true },
      { id: "qwen4-35b-a3b-abliterated", name: "Qwen 4 35B-A3B Abliterated", contextLimit: 65536, outputLimit: 8192, multimodal: true },
    ]);
    expect(basaltModels({ AIS_BASALT_MODELS: "  " })).toEqual(DEFAULT_BASALT_MODELS);
    expect(basaltModels({ AIS_BASALT_MODELS: "model-a=Model A, model-b, model-a=Duplicate" })).toEqual([
      { id: "model-a", name: "Model A" },
      { id: "model-b", name: "model-b" },
    ]);
  });

  test("basaltContextLimit and basaltOutputLimit default and honour positive integer env overrides", () => {
    expect(DEFAULT_BASALT_CONTEXT_LIMIT).toBe(65536);
    expect(DEFAULT_BASALT_OUTPUT_LIMIT).toBe(8192);
    expect(basaltContextLimit({})).toBe(65536);
    expect(basaltOutputLimit({})).toBe(8192);
    expect(basaltContextLimit({ AIS_BASALT_CTX_SIZE: " 131072 " })).toBe(131072);
    expect(basaltOutputLimit({ AIS_BASALT_OUTPUT_LIMIT: "16384" })).toBe(16384);
    for (const bad of ["", "  ", "0", "-100", "4096.5", "32k", "abc"]) {
      expect(basaltContextLimit({ AIS_BASALT_CTX_SIZE: bad })).toBe(65536);
      expect(basaltOutputLimit({ AIS_BASALT_OUTPUT_LIMIT: bad })).toBe(8192);
    }
  });

  test("adapter is OpenAI-compatible, sends no upstream auth headers, and is not refreshable", () => {
    process.env.AIS_BASALT_UPSTREAM = `${UPSTREAM}/`;
    const adapter = adapterFor(BASALT_PROVIDER);
    expect(adapter.upstreamBase("openai")).toBe(UPSTREAM);
    expect(adapter.authHeaders({ identity: "cluster", accessToken: "" }, new Headers())).toEqual({});
    expect(adapter.refreshable).toBe(false);
    expect(adapter.usageStyle("openai")).toBe("openai-chat");
    expect(adapter.usageStyle("openai", "/chat/completions")).toBe("openai-chat");
    expect(adapter.usageStyle("openai", "/responses")).toBe("openai-responses");
  });
});

describe("basalt registry and credentials", () => {
  test("returns synthetic cluster identity and static empty credential by default", async () => {
    delete process.env.AIS_BASALT_UPSTREAM;
    expect(await loadRegistryFor(BASALT_PROVIDER)).toEqual({
      version: 1,
      identities: [{ name: BASALT_CLUSTER_IDENTITY, label: "Cluster", configDir: "" }],
    });
    const cache = new CredentialCache();
    expect(await cache.loggedOut(BASALT_PROVIDER, BASALT_CLUSTER_IDENTITY)).toBe(false);
    expect(await cache.get(BASALT_PROVIDER, BASALT_CLUSTER_IDENTITY)).toEqual({
      identity: BASALT_CLUSTER_IDENTITY,
      accessToken: "",
    });
  });

  test("returns empty registry and dead credential when AIS_BASALT_UPSTREAM is explicitly empty", async () => {
    process.env.AIS_BASALT_UPSTREAM = "";
    expect(await loadRegistryFor(BASALT_PROVIDER)).toEqual({ version: 1, identities: [] });
    const cache = new CredentialCache();
    expect(await cache.loggedOut(BASALT_PROVIDER, BASALT_CLUSTER_IDENTITY)).toBe(true);
    await expect(cache.get(BASALT_PROVIDER, BASALT_CLUSTER_IDENTITY)).rejects.toBeInstanceOf(GatewayCredentialError);
  });
});

describe("basalt pricing", () => {
  test("prices basalt requests and default models at $0", () => {
    expect(estimateCost(BASALT_PROVIDER, { model: DEFAULT_BASALT_MODEL, inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(0);
    expect(estimateCost(BASALT_PROVIDER, { model: "custom-basalt-model", inputTokens: 10_000, outputTokens: 5_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(0);
    expect(estimateChatModelTokenCost("qwen4-35b-a3b-uncensored", 100_000, 50_000, 0, 0)).toBe(0);
    expect(estimateChatModelTokenCost("qwen4-35b-a3b-abliterated", 100_000, 50_000, 0, 0)).toBe(0);
    const pricing = buildPricingResponse({ fetchedAt: 0, prices: {} }, [{ provider: BASALT_PROVIDER, model: "custom-basalt-model" }]);
    const row = pricing.models.find((m) => m.provider === BASALT_PROVIDER && m.model === "custom-basalt-model");
    expect(row).toMatchObject({
      provider: BASALT_PROVIDER,
      model: "custom-basalt-model",
      inputPer1M: 0,
      outputPer1M: 0,
      cacheReadPer1M: 0,
      cacheWritePer1M: 0,
      source: "fallback",
      vendor: "Basalt",
    });
  });
});

describe("basalt proxy routing", () => {
  test("forwards chat completions, responses and models to AIS_BASALT_UPSTREAM without gateway auth headers and records $0 cost", async () => {
    process.env.AIS_BASALT_UPSTREAM = "http://basalt.example.invalid:8080";
    const store = new MemoryGatewayStore();
    await store.putApp({
      name: "agents-basalt",
      owner: "test",
      namespace: "agents",
      provider: BASALT_PROVIDER,
      style: "openai",
      target: { kind: "pool" },
      state: "active",
      createdAt: "2026-12-09T00:00:00.000Z",
    });
    const minted = generateToken();
    await store.addToken({
      app: "agents-basalt",
      prefix: minted.prefix,
      hash: minted.hash,
      createdAt: "2026-12-09T00:00:00.000Z",
    });

    const seen: Array<{ url: string; auth: string | null; method: string }> = [];
    const ledger = new LedgerBuffer(store, { max: 100, flushMs: 60_000 });
    const creds = new CredentialCache();
    const app = createGatewayApp({
      store,
      ledger,
      creds,
      usageFor: async () => undefined,
      poolMembers: async () => [BASALT_CLUSTER_IDENTITY],
      now: () => new Date("2026-12-09T00:00:00.000Z"),
      metrics: noopMetrics,
      log: () => undefined,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        seen.push({ url, auth: headers.get("authorization"), method: init?.method ?? "GET" });
        if (url.endsWith("/models")) {
          return Response.json({ object: "list", data: DEFAULT_BASALT_MODELS.map((m) => ({ id: m.id, object: "model" })) });
        }
        if (url.endsWith("/responses")) {
          return Response.json({
            id: "resp_1",
            model: DEFAULT_BASALT_MODEL,
            status: "completed",
            usage: { input_tokens: 120, output_tokens: 45 },
          });
        }
        return Response.json({
          id: "chatcmpl_1",
          model: DEFAULT_BASALT_MODEL,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 200, completion_tokens: 80 },
        });
      }) as typeof fetch,
    });

    const auth = { authorization: `Bearer ${minted.token}`, "content-type": "application/json" };

    const chatRes = await app.request("http://gw.example.test/agents-basalt/chat/completions", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: DEFAULT_BASALT_MODEL, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(chatRes.status).toBe(200);
    await chatRes.json();

    const respRes = await app.request("http://gw.example.test/agents-basalt/responses", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: DEFAULT_BASALT_MODEL, input: "hi" }),
    });
    expect(respRes.status).toBe(200);
    await respRes.json();

    const modelsRes = await app.request("http://gw.example.test/agents-basalt/v1/models", {
      method: "GET",
      headers: { authorization: `Bearer ${minted.token}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
    expect(modelsJson.data.map((m) => m.id)).toEqual(["qwen4-35b-a3b-uncensored", "qwen4-35b-a3b-abliterated"]);

    expect(seen).toEqual([
      { url: `${UPSTREAM}/chat/completions`, auth: null, method: "POST" },
      { url: `${UPSTREAM}/responses`, auth: null, method: "POST" },
      { url: `${UPSTREAM}/models`, auth: null, method: "GET" },
    ]);

    await ledger.flush();
    const rows = await store.usageByModel(new Date(0));
    const chatRow = rows.find((r) => r.provider === BASALT_PROVIDER && r.model === DEFAULT_BASALT_MODEL);
    expect(chatRow).toBeDefined();
    expect(chatRow!.inputTokens).toBe(320);
    expect(chatRow!.outputTokens).toBe(125);
    expect(chatRow!.estCostUsd).toBe(0);
    expect(chatRow!.unpricedRequests).toBe(0);
  });
});
