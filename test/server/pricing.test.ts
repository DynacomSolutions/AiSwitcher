import { describe, expect, test } from "bun:test";
import {
  estimateBedrockTokenCost,
  setFetchedBedrockPriceLookup,
  setFetchedChatPriceLookup,
  setFetchedOpencodePriceLookup,
} from "../../src/identities/model-pricing.ts";
import { estimateCost } from "../../src/gateway/usage.ts";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import type { HomeFileRow } from "../../src/gateway/home-store.ts";
import type { ModelsCheckReport } from "../../src/gateway/models-check.ts";
import type { GatewayModelsDeps } from "../../src/server/gateway-models.ts";
import { createSharedPricingReader } from "../../src/server/pricing-snapshot.ts";
import {
  buildPricingResponse,
  extractUsageObservedModels,
  inferPricingProvider,
  normalisePricingProvider,
  type PricingResponse,
} from "../../src/server/pricing.ts";

const base = {
  token: "t",
  port: 47129,
  startedAt: Date.now(),
  peerAddress: "127.0.0.1",
  peerPort: 50000,
  peerUid: () => process.getuid?.(),
};
const headers = { Host: "127.0.0.1:47129" };
const appWith = (extra: Partial<ConsoleAppDeps> = {}) => createApp({ ...base, ...extra });

const catalogueModel = "SYNTHETIC_FIXTURE-catalogue-model";
const filteredModel = "SYNTHETIC_FIXTURE-filtered-model";
const usageModel = "SYNTHETIC_FIXTURE-usage-model";
const catalogue = (model: string, generatedAt = new Date().toISOString()): ModelsCheckReport => ({
  generatedAt,
  entries: [{
    id: ["grok", "synthetic-fixture"].join("."),
    provider: "grok",
    kind: "identity",
    name: "synthetic-fixture",
    upstream: { ok: true, models: [model], stages: [] },
    apps: [],
    mismatches: 0,
  }],
});

function pricingApp(ha: boolean, deps: Partial<ConsoleAppDeps>) {
  const previous = process.env.AIS_CONSOLE_HA;
  process.env.AIS_CONSOLE_HA = ha ? "1" : "0";
  try {
    return appWith(deps);
  } finally {
    if (previous === undefined) delete process.env.AIS_CONSOLE_HA;
    else process.env.AIS_CONSOLE_HA = previous;
  }
}

const pricing = async (app: ReturnType<typeof createApp>): Promise<PricingResponse> => {
  const response = await app.request("/api/pricing", { headers });
  expect(response.status).toBe(200);
  return response.json() as Promise<PricingResponse>;
};

const gatewayAdmin: NonNullable<GatewayModelsDeps["adminConfig"]> = async () => ({ url: `http://${headers.Host}`, token: "SYNTHETIC_FIXTURE_ADMIN" });

function testClock() {
  let elapsed = 0;
  const queue: { at: number; run: () => void }[] = [];
  const delay = (ms: number) => new Promise<void>((run) => { queue.push({ at: elapsed + ms, run }); });
  return {
    get elapsed() { return elapsed; },
    now: () => Date.UTC(2026, 11, 6) + elapsed,
    timeout: (ms: number) => {
      const controller = new AbortController();
      queue.push({ at: elapsed + ms, run: () => controller.abort(new DOMException("Deadline elapsed", "TimeoutError")) });
      return controller.signal;
    },
    delay,
    async advance(ms: number) {
      const end = elapsed + ms;
      await Bun.sleep(0);
      for (;;) {
        queue.sort((a, b) => a.at - b.at);
        const timer = queue[0];
        if (!timer || timer.at > end) break;
        queue.shift();
        elapsed = timer.at;
        timer.run();
        await Bun.sleep(0);
      }
      elapsed = end;
    },
  };
}

function sharedPricingFixture(clock?: ReturnType<typeof testClock>) {
  let revision: HomeFileRow | undefined;
  let storeDelay = 0;
  const now = clock?.now ?? Date.now;
  const edition = new Date(now()).toISOString();
  const storageDelay = async (signal: AbortSignal | undefined) => {
    if (storeDelay) await clock?.delay(storeDelay);
    signal?.throwIfAborted();
  };
  const path = "console/pricing/snapshot-v1.json";
  const store = {
    list: async () => [],
    close: async () => {},
    get: async (paths: string[], signal?: AbortSignal) => {
      await storageDelay(signal);
      return revision && paths.includes(path) ? [revision] : [];
    },
    put: async (name: string, content: Buffer, { account, kind, expectedVersion }: Pick<HomeFileRow, "account" | "kind"> & { expectedVersion?: number | null }, signal?: AbortSignal) => {
      await storageDelay(signal);
      expect(name).toBe(path);
      if (expectedVersion !== (revision?.version ?? null)) return { ok: false } as const;
      const version = (revision?.version ?? 0) + 1;
      revision = { path, content, account, kind, version, sha256: "" };
      return { ok: true, version } as const;
    },
  };
  const requests: string[] = [];
  let mode: "ok" | "failed upstream" | "failed stage" | "empty" | "offline" | "hanging" = "ok";
  let catalogueAbortedAt: number | undefined;
  const gatewayFetch = (async (input, init) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    if (url.pathname === "/models-check") {
      if (mode === "offline") return new Response(null, { status: 503 });
      if (mode === "hanging") {
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => {
          catalogueAbortedAt = clock?.elapsed;
          reject(init.signal?.reason);
        }, { once: true }));
      }
      const report = catalogue(url.search ? filteredModel : catalogueModel, edition);
      if (mode === "empty") report.entries.length = 0;
      if (mode === "failed upstream" || mode === "failed stage") {
        report.entries.push({
          ...report.entries[0]!,
          id: ["kimi", "synthetic-fixture"].join("."),
          provider: "kimi",
          upstream: {
            ok: mode === "failed stage", models: [],
            stages: mode === "failed stage" ? [{ stage: "upstream", ok: false, detail: "Synthetic refusal" }] : [],
          },
        });
      }
      return Response.json(report);
    }
    if (url.pathname === "/usage/models") {
      expect(url.searchParams.get("until")).toBeTruthy();
      return Response.json({ models: [{ provider: "grok", identity: "synthetic-fixture", model: usageModel, inputTokens: 10 }] });
    }
    if (url.pathname === "/usage/models/daily") {
      expect(url.searchParams.get("tz")).toBe("Asia/Bangkok");
      return Response.json({ days: [] });
    }
    expect(init?.headers).toBeUndefined();
    if (url.hostname === "models.dev") {
      return Response.json({
        openai: { models: { "gpt-SYNTHETIC_FIXTURE-mdev": { cost: { input: 2, output: 8, cache_read: 0.2 } } } },
      });
    }
    if (url.hostname === "opencode.ai") {
      return Response.json({
        data: [{ id: "kimi-SYNTHETIC_FIXTURE-go", type: "chat", cost: { text: { input: { price: 0.3, cache: { read: 0.01 } }, output: { price: 1.2 } } } }],
      });
    }
    expect(url.pathname).toEndWith("model_prices_and_context_window.json");
    return Response.json({ "grok-SYNTHETIC_FIXTURE-priced": { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 } });
  }) as typeof fetch;
  const deps = {
    gatewayModels: { adminConfig: gatewayAdmin, fetch: gatewayFetch },
    gatewayRegistry: { store },
    usageZone: () => "Asia/Bangkok",
    pricing: { priceSource: { snapshot: () => { throw new Error("Local source read"); } } },
  };
  return {
    replica: () => clock ? pricingApp(false, {
      ...deps,
      pricing: { sharedSnapshot: createSharedPricingReader({ adminConfig: gatewayAdmin, store, fetch: gatewayFetch, zone: "Asia/Bangkok", now, timeout: clock.timeout }) },
    }) : pricingApp(true, deps),
    requests,
    edition,
    get catalogueAbortedAt() { return catalogueAbortedAt; },
    get version() { return revision?.version; },
    row: () => JSON.parse(revision!.content.toString()),
    replace: (content: string) => {
      revision = { path, kind: "derived", account: null, sha256: "", version: revision?.version ?? 1, content: Buffer.from(content) };
    },
    setMode: (next: typeof mode) => { mode = next; },
    delayStore: (ms: number) => { storeDelay = ms; },
  };
}

describe("pricing helpers", () => {
  test("infers canonical providers from model identifiers", () => {
    expect(inferPricingProvider("claude-opus-5")).toBe("anthropic");
    expect(inferPricingProvider("gpt-5.6-sol")).toBe("openai");
    expect(inferPricingProvider("o3-mini")).toBe("openai");
    expect(inferPricingProvider("gemini-4-neon")).toBe("gemini");
    expect(inferPricingProvider("grok-4.6")).toBe("grok");
    expect(inferPricingProvider("kimi-k3")).toBe("kimi");
    expect(inferPricingProvider("glm-5.3")).toBe("zai");
    expect(inferPricingProvider("anthropic/claude-sonnet-5")).toBe("anthropic");
    expect(inferPricingProvider("custom-model-xyz")).toBe("other");
  });

  test("normalises gateway provider labels to pricing providers", () => {
    expect(normalisePricingProvider("claude", "claude-opus-5")).toBe("anthropic");
    expect(normalisePricingProvider("codex", "gpt-5.6")).toBe("openai");
    expect(normalisePricingProvider("xai", "grok-4.6")).toBe("grok");
    expect(normalisePricingProvider("moonshot", "kimi-k3")).toBe("kimi");
    expect(normalisePricingProvider("opencode-go", "glm-5")).toBe("opencode");
    expect(normalisePricingProvider("", "gemini-4-neon")).toBe("gemini");
  });
});

describe("GET /api/pricing", () => {
  test("HA replicas use one shared snapshot with the full catalogue", async () => {
    const fixture = sharedPricingFixture();
    const first = fixture.replica();
    const second = fixture.replica();
    expect((await first.request("/api/models?provider=grok", { headers })).status).toBe(200);
    const [a, b] = await Promise.all([pricing(first), pricing(second)]);
    expect(a.models).toEqual(b.models);
    expect(a.unpricedCount).toBe(2);
    expect(a.unpricedCount).toBe(b.unpricedCount);
    expect(a.models.find((m) => m.model.toLowerCase() === catalogueModel.toLowerCase())?.used).toBe(false);
    expect(a.models.find((m) => m.model.toLowerCase() === usageModel.toLowerCase())?.used).toBe(true);
    expect(a.models.some((m) => m.model.toLowerCase() === filteredModel.toLowerCase())).toBe(false);
    expect(fixture.requests.filter((path) => path === "/models-check")).toHaveLength(1);
    expect(fixture.requests.filter((path) => path.endsWith("model_prices_and_context_window.json"))).toHaveLength(1);
    expect(fixture.version).toBe(2);
  });

  test.each(["empty", "failed stage", "failed upstream"] as const)("%s catalogue keeps the last snapshot", async (mode) => {
    const fixture = sharedPricingFixture();
    const first = fixture.replica();
    const fresh = await pricing(first);
    const row = fixture.row();
    expect(row.snapshot.catalogue.revision).toBe(fixture.edition);
    expect(row.snapshot.usage.revision).toBeTruthy();
    expect(row.snapshot.prices.fetchedAt).toBeGreaterThan(0);

    row.refreshAfter = 0;
    fixture.replace(JSON.stringify(row));
    fixture.setMode(mode);
    const second = fixture.replica();
    expect((await pricing(first)).stale).toBe(true);
    await Bun.sleep(0);
    const saved = fixture.row();
    expect(saved.snapshot).toEqual(row.snapshot);
    expect(saved.stale).toBe(true);
    expect(saved.refreshing).toBeUndefined();
    expect(saved.refreshAfter - Date.now()).toBeLessThanOrEqual(5_000);
    expect(fixture.version).toBe(4);
    const { snapshotAgeSeconds: _freshAge, ...freshBody } = fresh;
    for (const replica of [first, second]) {
      const { snapshotAgeSeconds, ...body } = await pricing(replica);
      expect(snapshotAgeSeconds).toBeGreaterThanOrEqual(0);
      expect(body).toEqual({ ...freshBody, stale: true });
    }
  });

  test("one ten-second cold deadline covers the cumulative store delays", async () => {
    const clock = testClock();
    const fixture = sharedPricingFixture(clock);
    fixture.delayStore(4_000);
    const response = fixture.replica().request("/api/pricing", { headers });
    await clock.advance(10_000);
    const result = await response;
    expect(result.status).toBe(503);
    expect(result.headers.get("retry-after")).toBe("5");
    expect(await result.json()).toEqual({ error: "catalogue_unavailable" });
    expect(fixture.version).toBe(1);
    await clock.advance(2_000);
    expect(fixture.version).toBe(1);
  }, 1_000);

  test("a cold store read that exceeds the deadline returns a retryable 503", async () => {
    const clock = testClock();
    const fixture = sharedPricingFixture(clock);
    fixture.delayStore(15_000);
    const response = fixture.replica().request("/api/pricing", { headers });
    await clock.advance(10_000);
    expect((await response).status).toBe(503);
    expect(fixture.requests).toEqual([]);
  }, 1_000);

  test("the catalogue fetch is cancelled after eight seconds", async () => {
    const clock = testClock();
    const fixture = sharedPricingFixture(clock);
    fixture.setMode("hanging");
    const response = fixture.replica().request("/api/pricing", { headers });
    await clock.advance(8_000);
    expect((await response).status).toBe(503);
    expect(fixture.catalogueAbortedAt).toBe(8_000);
    expect(fixture.row().refreshAfter - clock.now()).toBe(5_000);
  }, 1_000);

  test("warm requests return stale prices while one replica refreshes under a lease", async () => {
    const clock = testClock();
    const fixture = sharedPricingFixture(clock);
    const owner = fixture.replica();
    const reader = fixture.replica();
    const fresh = await pricing(owner);
    await clock.advance(180_000);
    const row = fixture.row();
    row.snapshot.usage.revision = new Date(clock.now()).toISOString();
    fixture.replace(JSON.stringify(row));
    fixture.setMode("hanging");
    const stale = await pricing(owner);
    expect(stale.stale).toBe(true);
    expect(stale.snapshotAgeSeconds).toBe(180);
    expect(stale.models).toEqual(fresh.models);
    await Bun.sleep(0);
    expect(fixture.row().refreshing).toBe(true);
    const held = fixture.row();
    delete held.stale;
    fixture.replace(JSON.stringify(held));
    expect((await pricing(reader)).stale).toBe(true);
    expect(fixture.requests.filter((path) => path === "/models-check")).toHaveLength(2);
    await clock.advance(8_000);
  }, 1_000);

  test("a slow store falls back to the last snapshot observed by this replica", async () => {
    const clock = testClock();
    const fixture = sharedPricingFixture(clock);
    const replica = fixture.replica();
    const fresh = await pricing(replica);
    fixture.delayStore(15_000);
    const response = pricing(replica);
    await clock.advance(10_000);
    expect((await response).models).toEqual(fresh.models);
    expect((await response).stale).toBe(true);
  }, 1_000);

  test("a cold catalogue failure returns a retryable JSON error and an expired lease can be reclaimed", async () => {
    const fixture = sharedPricingFixture();
    const app = fixture.replica();
    fixture.setMode("offline");
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await app.request("/api/pricing", { headers });
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect(await res.json()).toEqual({ error: "catalogue_unavailable" });
    }
    expect(fixture.requests.filter((path) => path === "/models-check")).toHaveLength(1);

    fixture.replace(JSON.stringify({ refreshing: true, refreshAfter: Date.now() - 1 }));
    fixture.setMode("ok");
    expect((await pricing(app)).unpricedCount).toBe(2);
    expect(fixture.version).toBe(4);
  });

  test("a replica replaces a corrupt shared row", async () => {
    const fixture = sharedPricingFixture();
    fixture.replace("SYNTHETIC_FIXTURE-invalid-json");
    expect((await pricing(fixture.replica())).unpricedCount).toBe(2);
    fixture.replace(JSON.stringify({ refreshAfter: Date.now() + 60_000, snapshot: {} }));
    expect((await pricing(fixture.replica())).unpricedCount).toBe(2);
    expect(fixture.version).toBe(5);
  });

  test("local pricing still uses the last catalogue observed by that app", async () => {
    let catalogueReads = 0;
    let usageReads = 0;
    const priceSnapshot = { fetchedAt: 0, prices: {} };
    const usage = [{ provider: "grok", model: usageModel }];
    const app = pricingApp(false, {
      gatewayModels: {
        adminConfig: gatewayAdmin,
        fetch: (async (_input: Parameters<typeof fetch>[0]) => {
          catalogueReads++;
          return Response.json(catalogue(catalogueModel));
        }) as typeof fetch,
      },
      pricing: {
        priceSource: { snapshot: () => priceSnapshot },
        liveUsageModels: async () => {
          usageReads++;
          return usage;
        },
      },
    });
    // The pre-HA handler renders the same fallback table with its observed inputs.
    const legacy = (models = usage) => buildPricingResponse(priceSnapshot, models, usage);
    expect(await pricing(app)).toEqual(legacy());
    expect(catalogueReads).toBe(0);
    expect((await app.request("/api/models", { headers })).status).toBe(200);
    expect(await pricing(app)).toEqual(legacy([...usage, { provider: "grok", model: catalogueModel }]));
    expect(catalogueReads).toBe(1);
    expect(usageReads).toBe(1);
  });

  test("requires the console guard", async () => {
    const app = appWith({ peerAddress: "203.0.113.9" });
    expect((await app.request("/api/pricing", { headers })).status).toBe(401);
    expect((await app.request("/api/pricing", { headers: { Host: "evil.example" } })).status).toBe(403);
  });

  test("returns LiteLLM, fallback, alias, and unpriced models with metadata", async () => {
    const fetchedAt = Date.UTC(2026, 10, 15, 12, 0, 0);
    const app = appWith({
      pricing: {
        priceSource: {
          snapshot: () => ({
            fetchedAt,
            prices: {
              "claude-opus-5": [6, 30, 0.6, 7.5],
              "grok-4.9-live": [2.5, 10, 0.25, 2.5],
            },
          }),
        },
        liveUsageModels: async () => [
          { provider: "claude", model: "claude-opus-5-20260101" },
          { provider: "gemini", model: "gemini-4-neon-high" },
          { provider: "kimi", model: "kimi-k9-unpriced" },
          { provider: "zai", model: "glm-99-unpriced" },
        ],
        liveCatalogueModels: async () => [
          { provider: "grok", model: "grok-99-catalogue-gap" },
        ],
      },
    });

    const res = await app.request("/api/pricing", { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as PricingResponse;
    expect(body.fetchedAt).toBe("2026-11-15T12:00:00.000Z");
    expect(body.litellmUrl).toContain("model_prices_and_context_window.json");
    expect(body.providers).toContain("anthropic");
    expect(body.providers).toContain("openai");
    expect(body.providers).toContain("gemini");
    expect(body.providers).toContain("zai");
    expect(body.providers).toContain("opencode");
    expect(body.providers).toContain("bedrock");

    // LiteLLM overrides fallback for the same chat model.
    const opus = body.models.find((m) => m.provider === "anthropic" && m.model === "claude-opus-5");
    expect(opus).toEqual({
      model: "claude-opus-5",
      provider: "anthropic",
      inputPer1M: 6,
      outputPer1M: 30,
      cacheReadPer1M: 0.6,
      cacheWritePer1M: 7.5,
      source: "litellm",
      used: false,
    });

    // Live LiteLLM-only model is included.
    const grokLive = body.models.find((m) => m.provider === "grok" && m.model === "grok-4.9-live");
    expect(grokLive?.source).toBe("litellm");
    expect(grokLive?.inputPer1M).toBe(2.5);

    // Fallback model absent from LiteLLM stays present.
    const sonnet = body.models.find((m) => m.provider === "anthropic" && m.model === "claude-sonnet-5");
    expect(sonnet?.source).toBe("fallback");
    expect(sonnet?.inputPer1M).toBe(2);

    // Built-in chat alias resolves to target rates.
    const builtInAlias = body.models.find((m) => m.model === "gemini-pro-orchestrator-neon");
    expect(builtInAlias).toEqual({
      model: "gemini-pro-orchestrator-neon",
      provider: "gemini",
      inputPer1M: 3,
      outputPer1M: 15,
      cacheReadPer1M: 0.15,
      cacheWritePer1M: 3,
      source: "alias",
      resolvedTo: "gemini-4-neon",
      used: false,
    });

    // Dated snapshot and effort-suffixed live models resolve via normaliseChatModelId.
    const dated = body.models.find((m) => m.model === "claude-opus-5-20260101");
    expect(dated?.source).toBe("alias");
    expect(dated?.resolvedTo).toBe("claude-opus-5");
    expect(dated?.inputPer1M).toBe(6);

    const effort = body.models.find((m) => m.model === "gemini-4-neon-high");
    expect(effort?.source).toBe("alias");
    expect(effort?.resolvedTo).toBe("gemini-4-neon");
    expect(effort?.inputPer1M).toBe(3);

    // Unpriced models from live usage and models catalogue surface explicitly.
    const unpricedKimi = body.models.find((m) => m.provider === "kimi" && m.model === "kimi-k9-unpriced");
    expect(unpricedKimi).toEqual({
      model: "kimi-k9-unpriced",
      provider: "kimi",
      inputPer1M: null,
      outputPer1M: null,
      cacheReadPer1M: null,
      cacheWritePer1M: null,
      source: "unpriced",
      used: true,
    });

    const unpricedZai = body.models.find((m) => m.provider === "zai" && m.model === "glm-99-unpriced");
    expect(unpricedZai?.source).toBe("unpriced");

    const unpricedGrok = body.models.find((m) => m.provider === "grok" && m.model === "grok-99-catalogue-gap");
    expect(unpricedGrok?.source).toBe("unpriced");

    // Pairs in recent live usage are used. The catalogue-only model is not.
    expect(dated?.used).toBe(true);
    expect(effort?.used).toBe(true);
    expect(unpricedZai?.used).toBe(true);
    expect(unpricedGrok?.used).toBe(false);
    expect(body.usageAvailable).toBe(true);

    expect(body.unpricedCount).toBe(3);
    expect(body.litellmCount + (body.modelsDevCount ?? 0) + (body.opencodeGoCount ?? 0) + body.fallbackCount + body.aliasCount + body.unpricedCount).toBe(body.models.length);
  });

  test("reports models-dev and opencode-go dynamic sources accurately", () => {
    const res = buildPricingResponse(
      {
        fetchedAt: Date.UTC(2026, 11, 27, 0, 0, 0),
        prices: {
          "gemini-4-helium": [1.5, 7.5, 0.075, 1.5],
          "synthetic-modelsdev-chat": [2, 8, 0.2, 2],
          "kimi-k3.2-flash": [0.3, 1.2, 0.006, 0.3],
        },
        sources: {
          "gemini-4-helium": "litellm",
          "synthetic-modelsdev-chat": "models-dev",
          "kimi-k3.2-flash": "opencode-go",
        },
        opencodePrices: {
          "kimi-k3.2-flash": [0.3, 1.2, 0.006, 0.3],
          "subq-savant-1.5": [0.1, 0.5, 0.01, 0.1],
        },
      },
      [
        { provider: "gemini", model: "gemini-4-helium" },
        { provider: "gemini", model: "gemini-helium-tiered-high" },
        { provider: "opencode", model: "kimi-k3.2-flash" },
        { provider: "subq", model: "subq-savant-1.5" },
      ],
    );
    expect(res.models.find((m) => m.model === "gemini-4-helium")?.source).toBe("litellm");
    expect(res.models.find((m) => m.model === "synthetic-modelsdev-chat")?.source).toBe("models-dev");
    expect(res.models.find((m) => m.provider === "opencode" && m.model === "kimi-k3.2-flash")?.source).toBe("opencode-go");
    expect(res.models.find((m) => m.provider === "opencode" && m.model === "subq-savant-1.5")?.source).toBe("opencode-go");
    expect(res.litellmCount).toBeGreaterThanOrEqual(1);
    expect(res.modelsDevCount).toBe(1);
    expect(res.opencodeGoCount).toBeGreaterThanOrEqual(2);
    expect(res.litellmCount + (res.modelsDevCount ?? 0) + (res.opencodeGoCount ?? 0) + res.fallbackCount + res.aliasCount + res.unpricedCount).toBe(res.models.length);
  });

  test("degrades cleanly when live usage or catalogue sources fail", async () => {
    const app = appWith({
      pricing: {
        priceSource: { snapshot: () => ({ fetchedAt: 0, prices: {} }) },
        liveUsageModels: async () => {
          throw new Error("gateway offline");
        },
        liveCatalogueModels: async () => {
          throw new Error("catalogue offline");
        },
      },
    });

    const res = await app.request("/api/pricing", { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PricingResponse;
    expect(body.fetchedAt).toBeNull();
    expect(body.fallbackCount).toBeGreaterThan(0);
    expect(body.unpricedCount).toBe(0);
    expect(body.usageAvailable).toBe(false);
    expect(body.models.every((m) => !m.used)).toBe(true);
  });

  test("junk model ids never reach the model list or the used flag", () => {
    const res = buildPricingResponse(
      { fetchedAt: 0, prices: {} },
      [{ provider: "claude", model: "<synthetic>" }, { provider: "claude", model: "unknown" }, { provider: "claude", model: "" }],
      [{ provider: "claude", model: "<synthetic>" }],
    );
    expect(res.models.some((m) => ["<synthetic>", "unknown", ""].includes(m.model))).toBe(false);
    expect(res.usageAvailable).toBe(false);
  });

  test("keeps Z.AI and OpenCode Go rates separate for shared model names", () => {
    const res = buildPricingResponse({ fetchedAt: 0, prices: {} });
    const zaiGlm = res.models.find((m) => m.provider === "zai" && m.model === "glm-5.3-flash");
    const opencodeGlm = res.models.find((m) => m.provider === "opencode" && m.model === "glm-5.3-flash");
    expect(zaiGlm?.inputPer1M).toBe(0.15);
    expect(opencodeGlm?.inputPer1M).toBe(0.15);
  });

  test("agrees with ledger precedence and labels Bedrock/OpenCode sources accurately", () => {
    const res = buildPricingResponse(
      {
        fetchedAt: Date.UTC(2026, 11, 27, 0, 0, 0),
        prices: {
          "deepseek-v4.1-flash": [0.3, 1.2, 0.006, 0.3],
          "glm-4.7-flash": [9.9, 9.9, 9.9, 9.9],
        },
        sources: {
          "deepseek-v4.1-flash": "litellm",
          "glm-4.7-flash": "models-dev",
        },
        bedrockPrices: {
          "us.amazon.mdev-only": [0.5, 1.5, 0.05, 0.5],
          "us.amazon.ll-only": [1, 3, 0.1, 1],
        },
        bedrockSources: {
          "us.amazon.mdev-only": "models-dev",
          "us.amazon.ll-only": "litellm",
        },
        opencodePrices: {
          "deepseek-v4.1-flash": [0.05, 0.1, 0.001, 0.05],
          "mdev-go-only": [0.2, 0.8, 0.02, 0.2],
          "live-go-only": [0.1, 0.4, 0.01, 0.1],
        },
        opencodeSources: {
          "deepseek-v4.1-flash": "opencode-go",
          "mdev-go-only": "models-dev",
          "live-go-only": "opencode-go",
        },
      },
      [
        { provider: "opencode", model: "deepseek-v4.1-flash" },
        { provider: "opencode", model: "mdev-go-only" },
        { provider: "opencode", model: "live-go-only" },
        { provider: "opencode", model: "longcat-2.5-free" },
        { provider: "zai", model: "glm-4.7-flash" },
      ],
    );
    // OpenCode row uses vendor list price (litellm) over cheaper OpenCode Go rate.
    const ds = res.models.find((m) => m.provider === "opencode" && m.model === "deepseek-v4.1-flash");
    expect(ds?.inputPer1M).toBe(0.3);
    expect(ds?.source).toBe("litellm");
    // OpenCode Go fallback rows report their real winning source.
    expect(res.models.find((m) => m.provider === "opencode" && m.model === "mdev-go-only")?.source).toBe("models-dev");
    expect(res.models.find((m) => m.provider === "opencode" && m.model === "live-go-only")?.source).toBe("opencode-go");
    // Unpriced free-suffixed model is unpriced (not $0).
    expect(res.models.find((m) => m.provider === "opencode" && m.model === "longcat-2.5-free")?.source).toBe("unpriced");
    // Z.AI keeps authoritative ZAI_MODEL_PRICES (0.07/0.4) to match estimateCost("zai", ...).
    const zaiFlash = res.models.find((m) => m.provider === "zai" && m.model === "glm-4.7-flash");
    expect(zaiFlash?.inputPer1M).toBe(0.07);
    expect(zaiFlash?.outputPer1M).toBe(0.4);
    // Bedrock rows report their real winning source.
    expect(res.models.find((m) => m.provider === "bedrock" && m.model === "us.amazon.mdev-only")?.source).toBe("models-dev");
    expect(res.models.find((m) => m.provider === "bedrock" && m.model === "us.amazon.ll-only")?.source).toBe("litellm");
  });

  test("guards PROVIDER_ALIASES and Z.ai lookup against prototype keys like constructor", () => {
    expect(inferPricingProvider("constructor/x")).toBe("other");
    expect(normalisePricingProvider("constructor", "openai/constructor/x")).toBe("constructor");
    const res = buildPricingResponse(
      { fetchedAt: 0, prices: {} },
      [
        { provider: "openai", model: "openai/constructor/x" },
        { provider: "constructor", model: "synth-model" },
        { provider: "zai", model: "constructor" },
      ],
    );
    expect(res.models.some((m) => m.model === "openai/constructor/x")).toBe(true);
    expect(res.models.some((m) => m.provider === "constructor" && m.model === "synth-model")).toBe(true);
    expect(res.models.some((m) => m.provider === "zai" && m.model === "constructor")).toBe(true);
  });

  test("resolves dated-only model IDs before stripping date suffixes and keeps Z.ai suffix and Bedrock regional parity", () => {
    const res = buildPricingResponse(
      {
        fetchedAt: Date.UTC(2026, 11, 27, 0, 0, 0),
        prices: {
          "synth-new-20270101": [4, 16, 0.4, 5],
          "anthropic.claude-haiku-4-5@20251001": [1.2, 6, 0.12, 1.5],
          "glm-5.2": [1.4, 4.4, 0.28, 1.4],
          "glm-5.3": [1.4, 4.4, 0.28, 1.4],
        },
        sources: {
          "synth-new-20270101": "litellm",
          "anthropic.claude-haiku-4-5@20251001": "litellm",
          "glm-5.2": "litellm",
          "glm-5.3": "litellm",
        },
        bedrockPrices: {
          "amazon.nova-premier-v1:0": [2.5, 12.5, 0.625, 2.5],
        },
        bedrockSources: {
          "amazon.nova-premier-v1:0": "litellm",
        },
      },
      [
        { provider: "openai", model: "synth-new-20270101" },
        { provider: "anthropic", model: "anthropic.claude-haiku-4-5@20251001" },
        { provider: "opencode", model: "glm-5.2:free" },
        { provider: "opencode", model: "glm-5.3-free" },
        { provider: "zai", model: "glm-5.2:free" },
        { provider: "zai", model: "glm-5.3-free" },
        { provider: "bedrock", model: "us.amazon.nova-premier-v1:0" },
      ],
    );
    expect(res.models.find((m) => m.model === "synth-new-20270101")?.inputPer1M).toBe(4);
    expect(res.models.find((m) => m.model === "anthropic.claude-haiku-4-5@20251001")?.inputPer1M).toBe(1.2);
    // OpenCode follows vendor chat catalogue first (owner rule: vendor list price wins over static Go table).
    expect(res.models.find((m) => m.provider === "opencode" && m.model === "glm-5.2:free")?.cacheReadPer1M).toBe(0.28);
    expect(res.models.find((m) => m.provider === "opencode" && m.model === "glm-5.3-free")?.cacheReadPer1M).toBe(0.28);
    // Z.ai suffix-normalised rows match the authoritative ZAI_MODEL_PRICES ledger rate ($0.26).
    const zaiFreeColon = res.models.find((m) => m.provider === "zai" && m.model === "glm-5.2:free");
    expect(zaiFreeColon?.cacheReadPer1M).toBe(0.26);
    expect(zaiFreeColon?.source).toBe("alias");
    expect(zaiFreeColon?.resolvedTo).toBe("glm-5.2");
    const zaiFreeDash = res.models.find((m) => m.provider === "zai" && m.model === "glm-5.3-free");
    expect(zaiFreeDash?.cacheReadPer1M).toBe(0.26);
    expect(zaiFreeDash?.source).toBe("alias");
    expect(zaiFreeDash?.resolvedTo).toBe("glm-5.3");
    // Bedrock regional inference-profile IDs resolve through region prefix stripping.
    const nova = res.models.find((m) => m.provider === "bedrock" && m.model === "us.amazon.nova-premier-v1:0");
    expect(nova?.inputPer1M).toBe(2.5);
    expect(nova?.source).toBe("alias");
    expect(nova?.resolvedTo).toBe("amazon.nova-premier-v1:0");
  });

  test("HA cold-start total failure logs failedSources and errors before rethrowing", async () => {
    const clock = testClock();
    const path = "console/pricing/snapshot-v1.json";
    let revision: HomeFileRow | undefined;
    const store = {
      list: async () => [],
      close: async () => {},
      get: async (paths: string[]) => (revision && paths.includes(path) ? [revision] : []),
      put: async (name: string, content: Buffer, meta: Pick<HomeFileRow, "account" | "kind"> & { expectedVersion?: number | null }) => {
        if (meta.expectedVersion !== (revision?.version ?? null)) return { ok: false } as const;
        const version = (revision?.version ?? 0) + 1;
        revision = { path: name, content, account: meta.account, kind: meta.kind, version, sha256: "" };
        return { ok: true, version } as const;
      },
    };
    const logs: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { logs.push(args.join(" ")); };
    try {
      const doFetch = (async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/models-check") return Response.json(catalogue(catalogueModel, new Date(clock.now()).toISOString()));
        if (url.pathname === "/usage/models") return Response.json({ models: [] });
        if (url.pathname === "/usage/models/daily") return Response.json({ days: [] });
        return new Response("upstream down", { status: 503 });
      }) as typeof fetch;
      const app = pricingApp(false, {
        pricing: { sharedSnapshot: createSharedPricingReader({ adminConfig: gatewayAdmin, store, fetch: doFetch, zone: "Asia/Bangkok", now: clock.now, timeout: clock.timeout }) },
      });
      const res = await app.request("/api/pricing", { headers });
      expect(res.status).toBe(503);
      const parsed = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
      const failure = parsed.find((entry) => entry.event === "pricing_price_refresh_failed");
      expect(failure).toBeDefined();
      expect(failure?.failedSources).toEqual(["litellm", "models-dev", "opencode-go"]);
      expect(Array.isArray(failure?.errors)).toBe(true);
      expect((failure?.errors as string[]).length).toBe(3);
    } finally {
      console.warn = origWarn;
    }
  });

  test("HA snapshot times out one hung pricing source independently while healthy sources succeed", async () => {
    const clock = testClock();
    const path = "console/pricing/snapshot-v1.json";
    let revision: HomeFileRow | undefined;
    const store = {
      list: async () => [],
      close: async () => {},
      get: async (paths: string[]) => (revision && paths.includes(path) ? [revision] : []),
      put: async (name: string, content: Buffer, meta: Pick<HomeFileRow, "account" | "kind"> & { expectedVersion?: number | null }) => {
        if (meta.expectedVersion !== (revision?.version ?? null)) return { ok: false } as const;
        const version = (revision?.version ?? 0) + 1;
        revision = { path: name, content, account: meta.account, kind: meta.kind, version, sha256: "" };
        return { ok: true, version } as const;
      },
    };
    let litellmAbortedAt: number | undefined;
    const logs: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { logs.push(args.join(" ")); };
    try {
      const doFetch = (async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/models-check") return Response.json(catalogue(catalogueModel, new Date(clock.now()).toISOString()));
        if (url.pathname === "/usage/models") return Response.json({ models: [] });
        if (url.pathname === "/usage/models/daily") return Response.json({ days: [] });
        if (url.pathname.endsWith("model_prices_and_context_window.json")) {
          return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => {
            litellmAbortedAt = clock.elapsed;
            reject(init.signal?.reason);
          }, { once: true }));
        }
        if (url.hostname === "models.dev") {
          return Response.json({ openai: { models: { "gpt-SYNTHETIC_FIXTURE-ok": { cost: { input: 2, output: 8 } } } } });
        }
        return Response.json({ data: [] });
      }) as typeof fetch;
      const app = pricingApp(false, {
        pricing: { sharedSnapshot: createSharedPricingReader({ adminConfig: gatewayAdmin, store, fetch: doFetch, zone: "Asia/Bangkok", now: clock.now, timeout: clock.timeout }) },
      });
      const pending = app.request("/api/pricing", { headers });
      await clock.advance(4_000);
      const res = await pending;
      expect(res.status).toBe(200);
      expect(litellmAbortedAt).toBe(4_000);
      const body = (await res.json()) as PricingResponse;
      expect(body.models.find((m) => m.model === "gpt-synthetic_fixture-ok")?.source).toBe("models-dev");
      const saved = JSON.parse(revision!.content.toString());
      // Partial refresh retries in 1 hour (3_600_000ms), NOT 24 hours.
      expect(saved.snapshot.pricesRefreshAfter - saved.snapshot.prices.fetchedAt).toBe(3_600_000);
      expect(logs.join("")).toContain("pricing_partial_refresh");
      expect(logs.join("")).toContain("litellm");
    } finally {
      console.warn = origWarn;
    }
  }, 1_000);

  test("Review #4: OpenCode alias, Z.ai explicit suffix, and Bedrock regional precedence match the ledger", () => {
    const prices: Record<string, readonly [number, number, number, number]> = {
      "glm-5.3-flash": [0.2, 0.5, 0.03, 0.2],
      "glm-5.2:free": [1.4, 4.4, 0.28, 1.4],
      "glm-5.3-free": [1.4, 4.4, 0.28, 1.4],
    };
    const bedrockPrices: Record<string, readonly [number, number, number, number]> = {
      "amazon.ergo-1.0": [1, 3, 0.03, 1.25],
    };
    const opencodePrices: Record<string, readonly [number, number, number, number]> = {
      "glm-5.3-flash": [0.15, 0.5, 0.03, 0.15],
    };

    const res = buildPricingResponse(
      {
        fetchedAt: Date.UTC(2026, 11, 27, 0, 0, 0),
        prices,
        sources: { "glm-5.3-flash": "litellm", "glm-5.2:free": "litellm", "glm-5.3-free": "litellm" },
        bedrockPrices,
        bedrockSources: { "amazon.ergo-1.0": "litellm" },
        opencodePrices,
        opencodeSources: { "glm-5.3-flash": "opencode-go" },
      },
      [
        { provider: "opencode", model: "opencode-go/ox-alpha-free" },
        { provider: "zai", model: "glm-5.2:free" },
        { provider: "zai", model: "glm-5.3-free" },
        { provider: "bedrock", model: "us.amazon.ergo-1.0" },
      ],
    );

    const tupleToPrice = (t: readonly [number, number, number, number] | undefined) =>
      t ? { usdPer1mInput: t[0], usdPer1mOutput: t[1], usdPer1mCacheRead: t[2], usdPer1mCacheWrite: t[3] } : undefined;
    setFetchedChatPriceLookup((id) => tupleToPrice(prices[id]));
    setFetchedBedrockPriceLookup((id) => tupleToPrice(bedrockPrices[id]));
    setFetchedOpencodePriceLookup((id) => tupleToPrice(opencodePrices[id]));
    try {
      // 1. OpenCode alias precedence: opencode-go/ox-alpha-free -> glm-5.3-flash vendor rate ($0.20), not Go ($0.15).
      const oxRow = res.models.find((m) => m.provider === "opencode" && m.model === "opencode-go/ox-alpha-free");
      expect(oxRow?.inputPer1M).toBe(0.2);
      expect(oxRow?.source).toBe("alias");
      expect(oxRow?.resolvedTo).toBe("glm-5.3-flash");
      expect(estimateCost("opencode", {
        model: "opencode-go/ox-alpha-free",
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })).toBeCloseTo(0.2, 6);

      // 2. Z.ai suffix precedence: explicit dynamic glm-5.2:free / glm-5.3-free at $0.28 never overrides ZAI_MODEL_PRICES ($0.26).
      for (const [model, target] of [["glm-5.2:free", "glm-5.2"], ["glm-5.3-free", "glm-5.3"]] as const) {
        const row = res.models.find((m) => m.provider === "zai" && m.model === model);
        expect(row?.cacheReadPer1M).toBe(0.26);
        expect(row?.source).toBe("alias");
        expect(row?.resolvedTo).toBe(target);
        expect(estimateCost("zai", {
          model,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 1_000_000,
          cacheWriteTokens: 0,
        })).toBeCloseTo(0.26, 6);
      }

      // 3. Bedrock regional precedence: dynamic base rate amazon.ergo-1.0 ($1.00) never shadows static us.amazon.ergo-1.0 ($1.10).
      const ergoUs = res.models.find((m) => m.provider === "bedrock" && m.model === "us.amazon.ergo-1.0");
      expect(ergoUs?.inputPer1M).toBe(1.1);
      expect(ergoUs?.outputPer1M).toBe(3.3);
      expect(ergoUs?.cacheReadPer1M).toBe(0.033);
      expect(ergoUs?.cacheWritePer1M).toBe(1.375);
      expect(estimateBedrockTokenCost("us.amazon.ergo-1.0", 1_000_000, 0, 0, 0)).toBeCloseTo(1.1, 6);
      expect(estimateCost("bedrock", {
        model: "us.amazon.ergo-1.0",
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      })).toBeCloseTo(1.1, 6);
    } finally {
      setFetchedChatPriceLookup(undefined);
      setFetchedBedrockPriceLookup(undefined);
      setFetchedOpencodePriceLookup(undefined);
    }
  });

  test("Review #4: HA cold refresh accepts Bedrock-only catalog (2 Bedrock, 0 chat, 0 Go)", async () => {
    const clock = testClock();
    const path = "console/pricing/snapshot-v1.json";
    let revision: HomeFileRow | undefined;
    const store = {
      list: async () => [],
      close: async () => {},
      get: async (paths: string[]) => (revision && paths.includes(path) ? [revision] : []),
      put: async (name: string, content: Buffer, meta: Pick<HomeFileRow, "account" | "kind"> & { expectedVersion?: number | null }) => {
        if (meta.expectedVersion !== (revision?.version ?? null)) return { ok: false } as const;
        const version = (revision?.version ?? 0) + 1;
        revision = { path: name, content, account: meta.account, kind: meta.kind, version, sha256: "" };
        return { ok: true, version } as const;
      },
    };
    const doFetch = (async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/models-check") return Response.json(catalogue(catalogueModel, new Date(clock.now()).toISOString()));
      if (url.pathname === "/usage/models") return Response.json({ models: [] });
      if (url.pathname === "/usage/models/daily") return Response.json({ days: [] });
      if (url.hostname === "models.dev") {
        return Response.json({
          "amazon-bedrock": {
            models: {
              "us.amazon.synth-a": { cost: { input: 1.1, output: 3.3, cache_read: 0.033, cache_write: 1.375 } },
              "amazon.synth-b": { cost: { input: 2.2, output: 6.6, cache_read: 0.066, cache_write: 2.75 } },
            },
          },
        });
      }
      if (url.hostname === "opencode.ai") return Response.json({ data: [] });
      return Response.json({});
    }) as typeof fetch;
    const app = pricingApp(false, {
      pricing: { sharedSnapshot: createSharedPricingReader({ adminConfig: gatewayAdmin, store, fetch: doFetch, zone: "Asia/Bangkok", now: clock.now, timeout: clock.timeout }) },
    });
    const res = await app.request("/api/pricing", { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PricingResponse;
    expect(body.models.find((m) => m.provider === "bedrock" && m.model === "us.amazon.synth-a")?.inputPer1M).toBe(1.1);
    expect(body.models.find((m) => m.provider === "bedrock" && m.model === "amazon.synth-b")?.inputPer1M).toBe(2.2);
  });
});

describe("used models from the gateway ledger", () => {
  const row = (provider: string, model: string | null, over: Record<string, number> = {}) => ({
    provider, identity: "m1", app: "web", model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estCostUsd: 0, unpricedRequests: 0, requests: 3, ...over,
  });
  test("a model id with requests and no tokens and no cost is not a used model", () => {
    const view = {
      configured: true,
      rows: [
        row("kimi", "SYNTHETIC_FIXTURE-no-such-model"),
        row("claude", "synthetic-fixture-model-b"),
        row("claude", "sonnet-x", { inputTokens: 5 }),
        row("claude", "sonnet-x"),
        row("codex", "gpt-x", { estCostUsd: 0.5 }),
      ],
    };
    expect(extractUsageObservedModels(view as never)).toEqual([
      { provider: "claude", model: "sonnet-x" },
      { provider: "codex", model: "gpt-x" },
    ]);
  });
});
