import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { BLOCKED_NON_CLI_REASONS, CLI_GUARDED_OAUTH_PROVIDERS, validateOAuthCliRequest, validateOAuthRealtimeRequest } from "../../src/gateway/cli-guard.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { claudeAdapter } from "../../src/gateway/providers/claude.ts";
import { geminiAdapter } from "../../src/gateway/providers/gemini.ts";
import { realtimeUpstreamHeaders } from "../../src/gateway/realtime-proxy.ts";
import { GATEWAY_PROVIDERS, PROVIDER_AUTH_MODEL, isOAuthSubscriptionProvider, providerAuthModel, type GatewayApp, type GatewayProvider } from "../../src/gateway/types.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

describe("provider auth-model classification", () => {
  test("classifies every GatewayProvider exhaustively", () => {
    for (const provider of GATEWAY_PROVIDERS) {
      expect(PROVIDER_AUTH_MODEL[provider]).toBeDefined();
      expect(providerAuthModel(provider)).toBe(PROVIDER_AUTH_MODEL[provider]);
    }
    expect(GATEWAY_PROVIDERS.filter((p) => isOAuthSubscriptionProvider(p)).sort()).toEqual([
      "claude",
      "codex",
      "gemini",
      "grok",
      "kimi",
    ]);
    expect(GATEWAY_PROVIDERS.filter((p) => providerAuthModel(p) === "api-key").sort()).toEqual([
      "bedrock",
      "grokbuild",
      "opencode",
      "subq",
      "zai",
    ]);
    expect(GATEWAY_PROVIDERS.filter((p) => providerAuthModel(p) === "self-hosted").sort()).toEqual([
      "basalt",
      "localllm",
    ]);
  });
});

describe("validateOAuthCliRequest & validateOAuthRealtimeRequest", () => {
  test("claude accepts claude-cli/ and rejects raw HTTP, missing UA, and other CLIs", () => {
    expect(validateOAuthCliRequest({ provider: "claude", method: "POST", rest: "/v1/messages", userAgent: "claude-cli/2.1.321 (external, cli)" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "claude", method: "POST", rest: "/v1/messages", userAgent: undefined })).toEqual({ ok: false, reason: "missing_user_agent", message: expect.any(String) });
    for (const ua of ["node", "undici", "curl/8.5.0", "python-requests/2.31.0", "Mozilla/5.0"]) {
      expect(validateOAuthCliRequest({ provider: "claude", method: "POST", rest: "/v1/messages", userAgent: ua })).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    }
    for (const ua of ["codex_cli_rs/0.167.0", "antigravity/cli/1.5.20", "opencode/2.5.1"]) {
      expect(validateOAuthCliRequest({ provider: "claude", method: "POST", rest: "/v1/messages", userAgent: ua })).toMatchObject({ ok: false, reason: "client_mismatch" });
    }
  });

  test("codex accepts codex_cli_rs/ and codex_exec/ and rejects raw HTTP, missing UA, and other CLIs", () => {
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: "codex_cli_rs/0.167.0 (Linux)" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: "codex_exec/0.167.0" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: null })).toMatchObject({ ok: false, reason: "missing_user_agent" });
    for (const ua of ["node", "undici", "curl/8.5.0", "python-requests/2.31.0"]) {
      expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: ua })).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    }
    for (const ua of ["claude-cli/2.1.321", "antigravity/cli/1.5.20"]) {
      expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: ua })).toMatchObject({ ok: false, reason: "client_mismatch" });
    }
  });

  test("gemini Antigravity accepts antigravity/ on v1internal and blocks v1beta protocol switching", () => {
    const agyUa = "antigravity/cli/1.5.20 (aidev_client; os_type=linux; arch=amd64)";
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1internal:streamGenerateContent", userAgent: agyUa, geminiRoute: "antigravity" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1beta/models/gemini-2.5-pro:generateContent", userAgent: agyUa, geminiRoute: "antigravity" })).toMatchObject({ ok: false, reason: "protocol_switch" });
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1internal:streamGenerateContent", userAgent: "opencode/2.5.1", geminiRoute: "antigravity" })).toMatchObject({ ok: false, reason: "client_mismatch" });
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1internal:streamGenerateContent", userAgent: "curl/8.5.0", geminiRoute: "antigravity" })).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1internal:streamGenerateContent", userAgent: undefined, geminiRoute: "antigravity" })).toMatchObject({ ok: false, reason: "missing_user_agent" });
  });

  test("gemini google-ai-plan accepts opencode/ on v1beta and blocks v1internal protocol switching", () => {
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1beta/models/gemini-2.5-pro:streamGenerateContent", userAgent: "opencode/2.5.1", geminiRoute: "google-ai-plan" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1beta/interactions", userAgent: "opencode/2.5.1", geminiRoute: "google-ai-plan" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1internal:streamGenerateContent", userAgent: "opencode/2.5.1", geminiRoute: "google-ai-plan" })).toMatchObject({ ok: false, reason: "protocol_switch" });
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1beta/models/gemini-2.5-pro:generateContent", userAgent: "antigravity/cli/1.5.20", geminiRoute: "google-ai-plan" })).toMatchObject({ ok: false, reason: "client_mismatch" });
    expect(validateOAuthCliRequest({ provider: "gemini", method: "POST", rest: "/v1beta/models/gemini-2.5-pro:generateContent", userAgent: "undici", geminiRoute: "google-ai-plan" })).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
  });

  test("realtime validation requires matching official CLI UA", () => {
    expect(validateOAuthRealtimeRequest("claude", "claude-cli/2.1.321")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("claude", undefined)).toMatchObject({ ok: false, reason: "missing_user_agent" });
    expect(validateOAuthRealtimeRequest("codex", "codex_cli_rs/0.167.0")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("codex", "node")).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    expect(validateOAuthRealtimeRequest("gemini", "antigravity/cli/1.5.20")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("gemini", "curl/8.5.0")).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
  });
});

describe("silent User-Agent auto-forgery removal", () => {
  test("realtimeUpstreamHeaders does not inject a forged claude-cli User-Agent", () => {
    const withoutUa = realtimeUpstreamHeaders(claudeAdapter, { identity: "a", accessToken: "SYNTHETIC_FIXTURE_tok" }, new Headers());
    expect(withoutUa["user-agent"]).toBeUndefined();
    const withUa = realtimeUpstreamHeaders(claudeAdapter, { identity: "a", accessToken: "SYNTHETIC_FIXTURE_tok" }, new Headers({ "user-agent": "claude-cli/2.1.321" }));
    expect(withUa["user-agent"]).toBe("claude-cli/2.1.321");
  });

  test("geminiAdapter.prepare preserves caller User-Agent and refuses v1beta -> v1internal wrapping", () => {
    const cred = { identity: "u1", accessToken: "SYNTHETIC_FIXTURE_tok", geminiRoute: "google-ai-plan" as const };
    const ultraRes = geminiAdapter.prepare!({
      method: "POST",
      rest: "/v1beta/interactions",
      search: "",
      body: new TextEncoder().encode(JSON.stringify({ model: "gemini-3-pro", input: "hi" })),
      headers: new Headers({ "user-agent": "opencode/2.5.1" }),
      cred,
    });
    expect(ultraRes && "refuse" in ultraRes).toBe(false);
    if (ultraRes && !("refuse" in ultraRes)) {
      expect(ultraRes.ownHeaders?.["user-agent"]).toBe("opencode/2.5.1");
    }

    const agyCred = { identity: "a1", accessToken: "SYNTHETIC_FIXTURE_tok", projectId: "SYNTHETIC_FIXTURE_proj", geminiRoute: "antigravity" as const };
    const wrappedRes = geminiAdapter.prepare!({
      method: "POST",
      rest: "/v1beta/models/gemini-2.5-pro:generateContent",
      search: "",
      body: new TextEncoder().encode(JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] })),
      headers: new Headers({ "user-agent": "antigravity/cli/1.5.20" }),
      cred: agyCred,
    });
    expect(wrappedRes && "refuse" in wrappedRes).toBe(true);
    if (wrappedRes && "refuse" in wrappedRes) {
      expect(wrappedRes.refuse.status).toBe(403);
      expect(wrappedRes.refuse.slug).toBe("official_cli_required");
    }
  });
});

describe("gateway proxy fail-closed enforcement and ais_gateway_blocked_non_cli_total", () => {
  async function harness() {
    const store = new MemoryGatewayStore();
    const metrics = new PrometheusMetrics({
      ledgerDepth: () => 0,
      ledgerDropped: () => 0,
      dbUp: () => 1,
      apps: () => 0,
      usageFreshnessSec: () => ({}),
      usageReadFailing: () => ({}),
    } as never);
    const upstreamCalls: { url: string; ua: string | null }[] = [];

    async function addApp(name: string, provider: GatewayProvider, style: GatewayApp["style"], target: GatewayApp["target"]) {
      const minted = generateToken();
      await store.putApp({
        name,
        owner: "test",
        namespace: "agents",
        provider,
        style,
        target,
        state: "active",
        createdAt: "2026-12-23T00:00:00.000Z",
      });
      await store.addToken({
        app: name,
        prefix: minted.prefix,
        hash: minted.hash,
        createdAt: "2026-12-23T00:00:00.000Z",
      });
      return minted.token;
    }

    const claudeTok = await addApp("cl", "claude", "anthropic", { kind: "pin", identity: "c1" });
    const codexTok = await addApp("cx", "codex", "openai", { kind: "pin", identity: "x1" });
    const agyTok = await addApp("gem-agy", "gemini", "gemini", { kind: "pool", route: "antigravity" });
    const ultraTok = await addApp("gem-ultra", "gemini", "gemini", { kind: "pool", route: "google-ai-plan" });
    const zaiTok = await addApp("zai-app", "zai", "anthropic", { kind: "pin", identity: "z1" });

    const deps: GatewayDeps = {
      store,
      ledger: new LedgerBuffer(store, { max: 100, flushMs: 60_000 }),
      creds: {
        get: async (provider, identity) => ({
          identity,
          accessToken: "SYNTHETIC_FIXTURE_access_token",
          ...(provider === "gemini" && identity.startsWith("a") ? { projectId: "SYNTHETIC_FIXTURE_project", geminiRoute: "antigravity" as const } : {}),
          ...(provider === "gemini" && identity.startsWith("u") ? { geminiRoute: "google-ai-plan" as const } : {}),
        }),
        refreshAfter401: async (_p, identity) => ({ identity, accessToken: "SYNTHETIC_FIXTURE_refreshed" }),
        geminiRouteOf: async (identity) => (identity.startsWith("u") ? "google-ai-plan" : "antigravity"),
      },
      usageFor: async () => undefined,
      poolMembers: async () => ["a1", "u1"],
      fetch: (async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const ua = new Headers(init?.headers).get("user-agent");
        upstreamCalls.push({ url, ua });
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
      now: () => new Date("2026-12-23T00:00:00.000Z"),
      metrics: metrics as unknown as GatewayMetrics,
      log: () => {},
    };

    const app = createGatewayApp(deps);
    return { app, metrics, upstreamCalls, tokens: { claudeTok, codexTok, agyTok, ultraTok, zaiTok } };
  }

  test("genuine official CLI traffic passes cleanly without altering User-Agent", async () => {
    const h = await harness();

    const cl = await h.app.fetch(new Request("http://gw.test/cl/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.claudeTok}`, "user-agent": "claude-cli/2.1.321 (external, cli)", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
    }));
    expect(cl.status).toBe(200);

    const cx = await h.app.fetch(new Request("http://gw.test/cx/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.codexTok}`, "user-agent": "codex_cli_rs/0.167.0 (Linux)", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    }));
    expect(cx.status).toBe(200);

    const agy = await h.app.fetch(new Request("http://gw.test/gem-agy/v1internal:generateContent", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.agyTok}`, "user-agent": "antigravity/cli/1.5.20 (aidev_client; os_type=linux)", "content-type": "application/json" },
      body: JSON.stringify({ project: "client-proj", model: "gemini-2.5-pro", request: { contents: [] } }),
    }));
    expect(agy.status).toBe(200);

    const ultra = await h.app.fetch(new Request("http://gw.test/gem-ultra/v1beta/interactions", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.ultraTok}`, "user-agent": "opencode/2.5.1", "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-3-pro", input: "hi" }),
    }));
    expect(ultra.status).toBe(200);

    expect(h.upstreamCalls.length).toBe(4);
    expect(h.upstreamCalls[3]!.ua).toBe("opencode/2.5.1");
  });

  test("API-key providers remain open to non-CLI callers", async () => {
    const h = await harness();
    const res = await h.app.fetch(new Request("http://gw.test/zai-app/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.zaiTok}`, "user-agent": "undici", "content-type": "application/json" },
      body: JSON.stringify({ model: "glm-5", messages: [] }),
    }));
    expect(res.status).toBe(200);
    expect(h.upstreamCalls.length).toBe(1);
  });

  test("raw HTTP, missing UA, client-mismatch, and v1beta->v1internal fail closed with 403 BEFORE fetch and increment ais_gateway_blocked_non_cli_total", async () => {
    const h = await harness();

    // 1. Missing UA on Claude
    const r1 = await h.app.fetch(new Request("http://gw.test/cl/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.claudeTok}`, "content-type": "application/json" },
      body: "{}",
    }));
    expect(r1.status).toBe(403);
    expect(r1.headers.get("x-ais-gateway-error")).toBe("official_cli_required");
    expect(((await r1.json()) as { error: { code: string } }).error.code).toBe("official_cli_required");

    // 2. Raw HTTP callers on Codex
    for (const ua of ["node", "undici", "curl/8.5.0", "python-requests/2.31.0"]) {
      const r = await h.app.fetch(new Request("http://gw.test/cx/v1/responses", {
        method: "POST",
        headers: { authorization: `Bearer ${h.tokens.codexTok}`, "user-agent": ua, "content-type": "application/json" },
        body: "{}",
      }));
      expect(r.status).toBe(403);
      expect(r.headers.get("x-ais-gateway-error")).toBe("official_cli_required");
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("official_cli_required");
    }

    // 3. Client mismatch on Claude (codex UA)
    const r3 = await h.app.fetch(new Request("http://gw.test/cl/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.claudeTok}`, "user-agent": "codex_cli_rs/0.167.0", "content-type": "application/json" },
      body: "{}",
    }));
    expect(r3.status).toBe(403);
    expect(r3.headers.get("x-ais-gateway-error")).toBe("official_cli_required");

    // 4. Protocol switch: v1beta -> v1internal on Gemini Antigravity pool (even with antigravity UA!)
    const r4 = await h.app.fetch(new Request("http://gw.test/gem-agy/v1beta/models/gemini-2.5-pro:generateContent", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.agyTok}`, "user-agent": "antigravity/cli/1.5.20", "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    }));
    expect(r4.status).toBe(403);
    expect(r4.headers.get("x-ais-gateway-error")).toBe("official_cli_required");
    expect(((await r4.json()) as { error: { reason: string } }).error.reason).toBe("official_cli_required");

    // Zero upstream fetches occurred for any blocked request!
    expect(h.upstreamCalls.length).toBe(0);

    // Prometheus metrics seeded and incremented with exact labels {provider,reason}
    const rendered = h.metrics.render();
    expect(rendered).toContain("# TYPE ais_gateway_blocked_non_cli_total counter");
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="claude",reason="missing_user_agent"} 1');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="claude",reason="client_mismatch"} 1');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="codex",reason="non_cli_user_agent"} 4');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="gemini",reason="protocol_switch"} 1');
    for (const provider of CLI_GUARDED_OAUTH_PROVIDERS) {
      for (const reason of BLOCKED_NON_CLI_REASONS) {
        expect(rendered).toContain(`ais_gateway_blocked_non_cli_total{provider="${provider}",reason="${reason}"}`);
      }
    }
  });

  test("gateway-internal meta routes (/ais/app) remain accessible without a CLI User-Agent", async () => {
    const h = await harness();
    const res = await h.app.fetch(new Request("http://gw.test/cl/ais/app", {
      method: "GET",
      headers: { authorization: `Bearer ${h.tokens.claudeTok}`, "user-agent": "curl/8.5.0" },
    }));
    expect(res.status).toBe(200);
  });
});
