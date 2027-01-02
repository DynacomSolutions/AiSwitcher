import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { bannedGatewayModel } from "../../src/gateway/banned-models.ts";
import { GATEWAY_ERROR_HEADER } from "../../src/gateway/errors.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { filterBannedModelList } from "../../src/gateway/models-union.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

async function makeGeminiGateway(
  route: "antigravity" | "google-ai-plan",
  fetchImpl: typeof fetch,
) {
  const store = new MemoryGatewayStore();
  const appRow: GatewayApp = {
    name: "gemini-app",
    owner: "test",
    namespace: "default",
    provider: "gemini",
    style: "gemini",
    target: { kind: "pool", route },
    state: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  const issued = generateToken();
  await store.putApp(appRow);
  await store.addToken({
    app: appRow.name,
    prefix: issued.prefix,
    hash: issued.hash,
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const metrics = new PrometheusMetrics({
    ledgerDepth: () => 0,
    ledgerDropped: () => 0,
  });
  const deps: GatewayDeps = {
    store,
    ledger,
    creds: {
      get: async (_provider, identity) => ({
        identity,
        accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
        geminiRoute: route,
        ...(route === "antigravity" ? { projectId: `proj-${identity}` } : {}),
      }),
      refreshAfter401: async (_provider, identity) => ({
        identity,
        accessToken: `tok-${identity}-new-SYNTHETIC_FIXTURE`,
        geminiRoute: route,
        ...(route === "antigravity" ? { projectId: `proj-${identity}` } : {}),
      }),
      geminiRouteOf: async () => route,
    },
    usageFor: async () =>
      route === "google-ai-plan"
        ? { status: "unavailable", windows: [], quotaUnknown: true, error: "quota unknown", capturedAt: "2026-12-01T00:00:00.000Z" }
        : { status: "live", windows: [{ label: "five-hour", utilization: 10 }], capturedAt: "2026-12-01T00:00:00.000Z" },
    poolMembers: async () => ["acct-1"],
    fetch: fetchImpl,
    now: () => new Date("2027-01-02T00:00:00.000Z"),
    metrics,
    log: () => undefined,
  };
  return { hono: createGatewayApp(deps), token: issued.token, metrics };
}

describe("bannedGatewayModel normalization", () => {
  test("matches exact, suffixed, models/-prefixed, and mixed-case banned models", () => {
    const hydrogenCases = [
      "gemini-4-hydrogen",
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-max",
      "gemini-4-hydrogen-minimal",
      "gemini-4-hydrogen-tiered-high",
      "gemini-4-hydrogen-sonar",
      "gemini-4-hydrogen-sonar-low",
      "models/gemini-4-hydrogen",
      "models/gemini-4-hydrogen-high",
      "MODELS/Gemini-4-Hydrogen-XHigh",
      "  Gemini-4-Hydrogen-Medium  ",
    ];
    for (const c of hydrogenCases) {
      expect(bannedGatewayModel(c)).toBe("gemini-4-hydrogen");
    }

    const flashWorkerCases = [
      "gemini-flash-worker-agy",
      "gemini-flash-worker-agy-low",
      "gemini-flash-worker-agy-medium",
      "gemini-flash-worker-agy-high",
      "gemini-flash-worker-agy-xhigh",
      "gemini-flash-worker-agy-max",
      "gemini-flash-worker-agy-minimal",
      "models/gemini-flash-worker-agy",
      "MODELS/Gemini-Flash-Worker-Agy-High",
    ];
    for (const c of flashWorkerCases) {
      expect(bannedGatewayModel(c)).toBe("gemini-flash-worker-agy");
    }
  });

  test("allows approved Gemini and non-Gemini models", () => {
    for (const allowed of [
      undefined,
      "",
      "gemini-4-neon",
      "gemini-4-neon-high",
      "gemini-4-neon-medium",
      "models/gemini-4-neon",
      "gemini-helium",
      "gemini-helium-medium",
      "models/gemini-helium-high",
      "claude-opus-5-6",
      "gpt-6.3-astra",
    ]) {
      expect(bannedGatewayModel(allowed)).toBeUndefined();
    }
  });
});

describe("ais-gateway banned-model enforcement", () => {
  test("rejects exact, suffixed, models/-prefixed, and mixed-case banned models on v1internal before upstream and increments ais_gateway_rejections_total", async () => {
    let upstreamCalls = 0;
    const { hono, token, metrics } = await makeGeminiGateway("antigravity", (async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ response: { candidates: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch);

    const bannedCases: Array<{ input: string; canonical: string }> = [
      { input: "gemini-4-hydrogen", canonical: "gemini-4-hydrogen" },
      { input: "gemini-4-hydrogen-high", canonical: "gemini-4-hydrogen" },
      { input: "gemini-4-hydrogen-tiered-high", canonical: "gemini-4-hydrogen" },
      { input: "models/gemini-4-hydrogen", canonical: "gemini-4-hydrogen" },
      { input: "MODELS/Gemini-4-Hydrogen-XHigh", canonical: "gemini-4-hydrogen" },
      { input: "gemini-flash-worker-agy", canonical: "gemini-flash-worker-agy" },
      { input: "models/Gemini-Flash-Worker-Agy-Medium", canonical: "gemini-flash-worker-agy" },
    ];

    for (const { input, canonical } of bannedCases) {
      const res = await hono.request("/gemini-app/v1internal:generateContent", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "antigravity/cli/1.6.7 (SYNTHETIC)",
        },
        body: JSON.stringify({
          project: "old",
          model: input,
          request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
        }),
      });
      expect(res.status).toBe(403);
      expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("banned_model");
      const text = await res.text();
      expect(text).toContain(canonical);
      expect(text).toContain("banned");
    }

    expect(upstreamCalls).toBe(0);
    const exposition = metrics.render();
    expect(exposition).toContain(`ais_gateway_rejections_total{app="gemini-app",reason="banned_model"} ${bannedCases.length}`);
  });

  test("rejects banned models on public v1beta/models/<model>:generateContent before upstream", async () => {
    let upstreamCalls = 0;
    const { hono, token, metrics } = await makeGeminiGateway("google-ai-plan", (async () => {
      upstreamCalls += 1;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch);

    for (const pathModel of ["gemini-4-hydrogen", "gemini-4-hydrogen-high", "Gemini-4-Hydrogen-Minimal", "gemini-flash-worker-agy"]) {
      const res = await hono.request(`/gemini-app/v1beta/models/${pathModel}:generateContent`, {
        method: "POST",
        headers: {
          "x-goog-api-key": token,
          "content-type": "application/json",
          "user-agent": "opencode/2.7.0",
        },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      });
      expect(res.status).toBe(403);
      expect(res.headers.get(GATEWAY_ERROR_HEADER)).toBe("banned_model");
    }
    expect(upstreamCalls).toBe(0);
    expect(metrics.render()).toContain('ais_gateway_rejections_total{app="gemini-app",reason="banned_model"} 4');
  });

  test("allows gemini-4-neon and gemini-helium requests through to upstream", async () => {
    const seenModels: string[] = [];
    const { hono, token, metrics } = await makeGeminiGateway("antigravity", (async (_url: string | URL | Request, init?: RequestInit) => {
      const bodyText = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body ?? "");
      const parsed = JSON.parse(bodyText) as { model?: string };
      if (parsed.model) seenModels.push(parsed.model);
      return new Response(JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch);

    for (const allowed of ["gemini-4-neon", "gemini-4-neon-high", "gemini-helium", "gemini-helium-medium"]) {
      const res = await hono.request("/gemini-app/v1internal:generateContent", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "antigravity/cli/1.6.7 (SYNTHETIC)",
        },
        body: JSON.stringify({
          project: "old",
          model: allowed,
          request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
        }),
      });
      expect(res.status).toBe(200);
    }
    expect(seenModels).toEqual(["gemini-4-neon", "gemini-4-neon-high", "gemini-helium", "gemini-helium-medium"]);
    expect(metrics.render()).not.toContain('reason="banned_model"');
  });

  test("filters banned models out of GET /v1beta/models and returns 404 on single-model lookup", async () => {
    let fetchCalls = 0;
    const { hono, token } = await makeGeminiGateway("antigravity", (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          models: {
            "gemini-4-neon": { displayName: "Gemini 4 Neon" },
            "gemini-helium": { displayName: "Gemini Helium" },
            "gemini-4-hydrogen": { displayName: "Gemini 4 Hydrogen" },
            "gemini-4-hydrogen-high": { displayName: "Gemini 4 Hydrogen High" },
            "gemini-4-hydrogen-tiered-high": { displayName: "Gemini 4 Hydrogen Tiered High" },
            "gemini-flash-worker-agy": { displayName: "Gemini Flash Worker" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch);

    const listRes = await hono.request("/gemini-app/v1beta/models", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { models: Array<{ name: string }> };
    expect(listJson.models.map((m) => m.name)).toEqual(["models/gemini-4-neon", "models/gemini-helium"]);

    const callsBeforeSingle = fetchCalls;
    const singleRes = await hono.request("/gemini-app/v1beta/models/gemini-4-hydrogen", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(singleRes.status).toBe(404);
    expect(fetchCalls).toBe(callsBeforeSingle);
  });

  test("filterBannedModelList strips banned entries and updates Anthropic first_id/last_id", () => {
    const filtered = filterBannedModelList({
      data: [
        { id: "gemini-4-hydrogen" },
        { id: "gemini-4-neon" },
        { id: "models/Gemini-Flash-Worker-Agy-High" },
        { id: "gemini-helium" },
      ],
      first_id: "gemini-4-hydrogen",
      last_id: "gemini-helium",
      has_more: false,
    });
    expect(filtered).toEqual({
      data: [{ id: "gemini-4-neon" }, { id: "gemini-helium" }],
      first_id: "gemini-4-neon",
      last_id: "gemini-helium",
      has_more: false,
    });
  });
});
