import { describe, expect, test } from "bun:test";
import type { GatewayDeps } from "../../src/gateway/app.ts";
import { ensureModelEntryDisplayLabel, ensureModelListDisplayLabels, listAppModels, poolModels } from "../../src/gateway/models-union.ts";
import type { ApiStyle, GatewayApp, GatewayProvider } from "../../src/gateway/types.ts";

function makeApp(provider: GatewayProvider, style: ApiStyle): GatewayApp {
  return {
    name: `test-${provider}`,
    provider,
    style,
    owner: "test",
    namespace: "agents",
    target: { kind: "pin", identity: "m1" },
    state: "active",
    createdAt: "2026-12-01T00:00:00Z",
  };
}

function makeDeps(body: unknown): GatewayDeps {
  return {
    store: {
      listMembers: async () => ["m1"],
      getPool: async () => undefined,
    } as unknown as GatewayDeps["store"],
    creds: {
      get: async () => ({ token: "SYNTHETIC_FIXTURE_token", kind: "api_key" }),
    } as unknown as GatewayDeps["creds"],
    fetch: (async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
    now: () => new Date("2026-12-22T00:00:00Z"),
  } as unknown as GatewayDeps;
}

describe("ensureModelListDisplayLabels", () => {
  test("normalises Claude /v1/models entries when display_name is missing or raw, preserving formatted labels", () => {
    const out = ensureModelListDisplayLabels(
      {
        data: [
          { id: "claude-opus-5-6", type: "model" },
          { id: "claude-sonnet-5-6", display_name: "claude-sonnet-5-6", type: "model" },
          { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5 (Fast)", type: "model" },
        ],
      },
      "anthropic",
    );
    expect(out.data).toEqual([
      { id: "claude-opus-5-6", type: "model", display_name: "Claude Opus 5.6" },
      { id: "claude-sonnet-5-6", display_name: "Claude Sonnet 5.6", type: "model" },
      { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5 (Fast)", type: "model" },
    ]);
  });

  test("normalises Codex, Grok, Kimi, Grok Build, and Gemini list shapes", () => {
    const codex = ensureModelListDisplayLabels(
      { models: [{ slug: "gpt-5.6-sol", display_name: "gpt-5.6-sol" }, { slug: "gpt-5-mini" }] },
      "openai",
    );
    expect(codex.models).toEqual([
      { slug: "gpt-5.6-sol", display_name: "GPT-5.6 Sol" },
      { slug: "gpt-5-mini", display_name: "GPT-5 Mini" },
    ]);

    const grok = ensureModelListDisplayLabels(
      { object: "list", data: [{ id: "grok-4.7-build", object: "model" }] as Array<Record<string, unknown>> },
      "openai",
    );
    expect(grok.data).toEqual([{ id: "grok-4.7-build", object: "model", display_name: "Grok 4.7 Build" }]);

    const kimi = ensureModelListDisplayLabels(
      { object: "list", data: [{ id: "k3" }, { id: "k3-256k", display_name: "k3-256k" }] },
      "openai",
    );
    expect(kimi.data).toEqual([
      { id: "k3", display_name: "K3" },
      { id: "k3-256k", display_name: "K3 256K" },
    ]);

    const grokbuild = ensureModelListDisplayLabels(
      { items: [{ id: "grok-code-fast-1" }] as Array<Record<string, unknown>> },
      "cursor",
    );
    expect(grokbuild.items).toEqual([{ id: "grok-code-fast-1", display_name: "Grok Code Fast 1" }]);

    const gemini = ensureModelListDisplayLabels(
      { models: [{ name: "models/gemini-2-5-pro" }, { name: "models/gemini-4-neon", displayName: "Gemini 4 Neon" }] },
      "gemini",
    );
    expect(gemini.models).toEqual([
      { name: "models/gemini-2-5-pro", displayName: "Gemini 2.5 Pro" },
      { name: "models/gemini-4-neon", displayName: "Gemini 4 Neon" },
    ]);
  });

  test("normalises single-model entries", () => {
    expect(ensureModelEntryDisplayLabel({ id: "claude-opus-5-6", type: "model" }, "anthropic")).toEqual({
      id: "claude-opus-5-6",
      type: "model",
      display_name: "Claude Opus 5.6",
    });
  });
});

describe("poolModels and listAppModels display-label shaping", () => {
  test("poolModels populates display_name on collection and single-model responses", async () => {
    const app = makeApp("claude", "anthropic");
    const collectionRes = await poolModels({
      app,
      deps: makeDeps({ data: [{ id: "claude-opus-5-6" }, { id: "claude-sonnet-5-6", display_name: "claude-sonnet-5-6" }] }),
      style: "anthropic",
      url: "https://api.anthropic.com/v1/models",
      incoming: new Headers(),
      signal: AbortSignal.timeout(5000),
      single: false,
    });
    expect(collectionRes.status).toBe(200);
    expect(await collectionRes.json()).toEqual({
      data: [
        { id: "claude-opus-5-6", display_name: "Claude Opus 5.6" },
        { id: "claude-sonnet-5-6", display_name: "Claude Sonnet 5.6" },
      ],
    });

    const singleRes = await poolModels({
      app,
      deps: makeDeps({ id: "claude-opus-5-6", type: "model" }),
      style: "anthropic",
      url: "https://api.anthropic.com/v1/models/claude-opus-5-6",
      incoming: new Headers(),
      signal: AbortSignal.timeout(5000),
      single: true,
    });
    expect(singleRes.status).toBe(200);
    expect(await singleRes.json()).toEqual({
      id: "claude-opus-5-6",
      type: "model",
      display_name: "Claude Opus 5.6",
    });
  });

  test("listAppModels returns normalised display labels when upstream omits them", async () => {
    const app = makeApp("grok", "openai");
    const models = await listAppModels(
      app,
      makeDeps({ object: "list", data: [{ id: "grok-4.7-build" }, { id: "grok-4.7-fast", display_name: "grok-4.7-fast" }] }),
      AbortSignal.timeout(5000),
    );
    expect(models).toEqual([
      { id: "grok-4.7-build", name: "Grok 4.7 Build" },
      { id: "grok-4.7-fast", name: "Grok 4.7 Fast" },
    ]);
  });
});
