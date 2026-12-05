import { describe, expect, test } from "bun:test";
import { createApp, type ConsoleAppDeps } from "../../src/server/app.ts";
import type { HomeFileRow } from "../../src/gateway/home-store.ts";
import type { GatewayModelsDeps } from "../../src/server/gateway-models.ts";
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
const catalogue = (model: string) => ({
  generatedAt: "2026-12-06T00:00:00.000Z",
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

const gatewayAdmin: GatewayModelsDeps["adminConfig"] = async () => ({ url: `http://${headers.Host}`, token: "SYNTHETIC_FIXTURE_ADMIN" });

function sharedPricingFixture() {
  let revision: HomeFileRow | undefined;
  const path = "console/pricing/snapshot-v1.json";
  const store: NonNullable<NonNullable<ConsoleAppDeps["gatewayRegistry"]>["store"]> = {
    list: async () => [],
    close: async () => {},
    get: async (paths) => revision && paths.includes(path) ? [revision] : [],
    put: async (name, content, { account, kind, expectedVersion }) => {
      expect(name).toBe(path);
      if (expectedVersion !== (revision?.version ?? null)) return { ok: false };
      const version = (revision?.version ?? 0) + 1;
      revision = { path, content, account, kind, version, sha256: "" };
      return { ok: true, version };
    },
  };
  const requests: string[] = [];
  let mode: "ok" | "partial" | "offline" = "ok";
  const gatewayFetch = (async (input, init) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    if (url.pathname === "/models-check") {
      if (mode === "offline") return new Response(null, { status: 503 });
      const report = catalogue(url.search ? filteredModel : catalogueModel);
      if (mode === "partial") {
        report.entries.push({
          ...report.entries[0]!,
          id: ["kimi", "synthetic-fixture"].join("."),
          provider: "kimi",
          upstream: { ok: false, models: [], stages: [] },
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
    replica: () => pricingApp(true, deps),
    requests,
    get version() { return revision?.version; },
    row: () => JSON.parse(revision!.content.toString()),
    replace: (content: string) => {
      revision = { path, kind: "derived", account: null, sha256: "", version: revision?.version ?? 1, content: Buffer.from(content) };
    },
    setMode: (next: typeof mode) => { mode = next; },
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

  test("a partial catalogue keeps the last snapshot and marks it stale across replicas", async () => {
    const fixture = sharedPricingFixture();
    const first = fixture.replica();
    const fresh = await pricing(first);
    const row = fixture.row();
    expect(row.snapshot.catalogue.revision).toBe(catalogue(catalogueModel).generatedAt);
    expect(row.snapshot.usage.revision).toBeTruthy();
    expect(row.snapshot.prices.fetchedAt).toBeGreaterThan(0);

    row.refreshAfter = 0;
    fixture.replace(JSON.stringify(row));
    fixture.setMode("partial");
    const second = fixture.replica();
    for (const replica of [first, second]) {
      const { snapshotAgeSeconds, ...body } = await pricing(replica);
      expect(snapshotAgeSeconds).toBeGreaterThanOrEqual(0);
      expect(body).toEqual({
        ...fresh, stale: true,
        catalogueRevision: row.snapshot.catalogue.revision,
        usageRevision: row.snapshot.usage.revision,
      });
    }
    expect(fixture.row().refreshAfter - Date.now()).toBeLessThanOrEqual(5_000);
    expect(fixture.version).toBe(4);
  });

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
    const app = pricingApp(false, {
      gatewayModels: {
        adminConfig: gatewayAdmin,
        fetch: (async (_input: Parameters<typeof fetch>[0]) => {
          catalogueReads++;
          return Response.json(catalogue(catalogueModel));
        }) as typeof fetch,
      },
      pricing: {
        priceSource: { snapshot: () => ({ fetchedAt: 0, prices: {} }) },
        liveUsageModels: async () => {
          usageReads++;
          return [{ provider: "grok", model: usageModel }];
        },
      },
    });
    // Full JSON response fingerprints from the pre-HA app with these fixtures.
    const bodyHash = async () => {
      const response = await app.request("/api/pricing", { headers });
      expect(response.status).toBe(200);
      return new Bun.CryptoHasher("sha256").update(await response.text()).digest("hex");
    };
    expect(await bodyHash()).toBe("97e73bb3e787b15a58a3f5c98eacf744dbfa6805b97c73e7da60d36d23a43944");
    expect(catalogueReads).toBe(0);
    expect((await app.request("/api/models", { headers })).status).toBe(200);
    expect(await bodyHash()).toBe("dd38e6a3b0b5d3950b7bacc0a6ea839d74ab1bd0f88c93d1985f82a81612c003");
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
    expect(body.litellmCount + body.fallbackCount + body.aliasCount + body.unpricedCount).toBe(body.models.length);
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
