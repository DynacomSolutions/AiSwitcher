import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import {
  BLOCKED_NON_CLI_REASONS,
  CLI_GUARDED_OAUTH_PROVIDERS,
  PRODUCT_APP_OWNER,
  validateOAuthCliRequest,
  validateOAuthRealtimeRequest,
  validateRegisteredOAuthApp,
} from "../../src/gateway/cli-guard.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { PrometheusMetrics, type GatewayMetrics } from "../../src/gateway/metrics.ts";
import { claudeAdapter } from "../../src/gateway/providers/claude.ts";
import { geminiAdapter } from "../../src/gateway/providers/gemini.ts";
import { realtimeUpstreamHeaders } from "../../src/gateway/realtime-proxy.ts";
import { GATEWAY_PROVIDERS, PROVIDER_AUTH_MODEL, isOAuthSubscriptionProvider, providerAuthModel, type GatewayApp, type GatewayProvider } from "../../src/gateway/types.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";

describe("provider auth-model classification", () => {
  test("classifies every GatewayProvider exhaustively and guards every OAuth provider", () => {
    for (const provider of GATEWAY_PROVIDERS) {
      expect(PROVIDER_AUTH_MODEL[provider]).toBeDefined();
      expect(providerAuthModel(provider)).toBe(PROVIDER_AUTH_MODEL[provider]);
    }
    const oauthProviders = GATEWAY_PROVIDERS.filter((p) => isOAuthSubscriptionProvider(p)).sort();
    expect(oauthProviders).toEqual([
      "claude",
      "codex",
      "gemini",
      "grok",
      "kimi",
    ]);
    expect([...CLI_GUARDED_OAUTH_PROVIDERS].sort() as GatewayProvider[]).toEqual(oauthProviders);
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

describe("registered app-first enforcement (validateRegisteredOAuthApp)", () => {
  test("allows authorized CLI/agent/T3/voice apps and blocks product/non-CLI apps regardless of User-Agent", () => {
    const allowedApps: Array<Pick<GatewayApp, "name" | "owner" | "namespace" | "provider" | "target" | "consumer">> = [
      { name: "agents-claude", owner: "ais-console", namespace: "agents", provider: "claude", target: { kind: "pool" }, consumer: "agents" },
      { name: "agents-codex", owner: "ais-console", namespace: "agents", provider: "codex", target: { kind: "pool" }, consumer: "agents" },
      { name: "agents-gemini", owner: "ais-console", namespace: "agents", provider: "gemini", target: { kind: "pool", route: "antigravity" }, consumer: "agents" },
      { name: "agents-gemini-opencode", owner: "ais-console", namespace: "agents", provider: "gemini", target: { kind: "pool", route: "google-ai-plan" }, consumer: "agents" },
      { name: "t3-gemini-pool", owner: "ais-console", namespace: "agents", provider: "gemini", target: { kind: "pool", route: "antigravity" }, consumer: "t3" },
      { name: "t3-codex-alice", owner: "ais-console", namespace: "dev", provider: "codex", target: { kind: "pin", identity: "alice" }, consumer: "t3" },
      { name: "ais-voice-claude", owner: "ais-voice", namespace: "agents", provider: "claude", target: { kind: "pool" }, consumer: "ais-voice" },
    ];
    for (const app of allowedApps) {
      expect(validateRegisteredOAuthApp(app)).toEqual({ ok: true });
    }

    const blockedApps: Array<Pick<GatewayApp, "name" | "owner" | "namespace" | "provider" | "target" | "consumer">> = [
      // Product app created via POST /api/gateway/apps/product (lives in namespace "agents" with PRODUCT_APP_OWNER)
      { name: "specmark-claude", owner: PRODUCT_APP_OWNER, namespace: "agents", provider: "claude", target: { kind: "pool" }, consumer: "specmark" },
      { name: "fringefinance-codex", owner: PRODUCT_APP_OWNER, namespace: "agents", provider: "codex", target: { kind: "pool" }, consumer: "fringefinance" },
      // Product app in a non-CLI namespace
      { name: "waltai-claude", owner: "ops", namespace: "product", provider: "claude", target: { kind: "pool" }, consumer: "waltai" },
      { name: "specmark-codex", owner: "ops", namespace: "specmark", provider: "codex", target: { kind: "pin", identity: "x1" }, consumer: "specmark" },
      // Manually created product pool app placed inside "agents" namespace
      { name: "waltai-claude", owner: "ops", namespace: "agents", provider: "claude", target: { kind: "pool" }, consumer: "waltai" },
    ];
    for (const app of blockedApps) {
      expect(validateRegisteredOAuthApp(app)).toMatchObject({ ok: false, reason: "disallowed_app" });
      // Even with a forged official CLI User-Agent, HTTP and realtime guards block with disallowed_app
      expect(
        validateOAuthCliRequest({
          provider: app.provider,
          method: "POST",
          rest: app.provider === "claude" ? "/v1/messages" : "/v1/responses",
          userAgent: app.provider === "claude" ? "claude-cli/2.1.100 (external, cli)" : "codex_cli_rs/0.178.0",
          app,
        }),
      ).toMatchObject({ ok: false, reason: "disallowed_app" });
      expect(
        validateOAuthRealtimeRequest(
          app.provider,
          app.provider === "claude" ? "claude-cli/2.1.100 (external, cli)" : "codex_cli_rs/0.178.0",
          app,
        ),
      ).toMatchObject({ ok: false, reason: "disallowed_app" });
    }
  });
});

describe("validateOAuthCliRequest & validateOAuthRealtimeRequest", () => {
  test("claude accepts claude-cli/ and rejects raw HTTP, missing UA, and other CLIs", () => {
    expect(validateOAuthCliRequest({ provider: "claude", method: "POST", rest: "/v1/messages", userAgent: "claude-cli/2.1.321 (external, cli)" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "claude", method: "POST", rest: "/v1/messages", userAgent: undefined })).toEqual({ ok: false, reason: "missing_user_agent", message: expect.any(String) });
    for (const ua of ["node", "undici", "curl/8.5.0", "python-requests/2.31.0", "Mozilla/5.0"]) {
      expect(validateOAuthCliRequest({ provider: "claude", method: "POST", rest: "/v1/messages", userAgent: ua })).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    }
    for (const ua of ["codex_cli_rs/0.167.0", "T3 Code/0.178.0", "codex_sdk_ts/0.178.0", "antigravity/cli/1.5.20", "opencode/2.5.1", "grok-shell/1.0.79", "kimi-code-cli/0.26.0"]) {
      expect(validateOAuthCliRequest({ provider: "claude", method: "POST", rest: "/v1/messages", userAgent: ua })).toMatchObject({ ok: false, reason: "client_mismatch" });
    }
  });

  test("codex accepts codex_cli_rs/, codex_exec/, codex_sdk_ts/, and T3 Code/ and rejects raw HTTP, missing UA, and other CLIs", () => {
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: "codex_cli_rs/0.167.0 (Linux)" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: "codex_exec/0.167.0" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: "codex_sdk_ts/0.178.0" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: "CODEX_SDK_TS/0.178.0 (Linux)" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: "T3 Code/0.178.0" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: "t3 code/0.178.0 (Linux; x86_64)" })).toEqual({ ok: true });
    expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: null })).toMatchObject({ ok: false, reason: "missing_user_agent" });
    for (const ua of ["node", "undici", "curl/8.5.0", "python-requests/2.31.0", "T3 Code/", "codex_sdk_ts/"]) {
      expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: ua })).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    }
    for (const ua of ["claude-cli/2.1.321", "antigravity/cli/1.5.20", "grok-shell/1.0.79", "kimi-code-cli/0.26.0"]) {
      expect(validateOAuthCliRequest({ provider: "codex", method: "POST", rest: "/v1/responses", userAgent: ua })).toMatchObject({ ok: false, reason: "client_mismatch" });
    }
  });

  test("grok accepts official Grok CLI UAs and rejects raw HTTP, missing UA, and other CLIs", () => {
    for (const ua of ["grok-shell/1.0.79 (linux; x86_64)", "grok-build/1.0.79", "grok-cli/1.0.79", "grok/1.0.79"]) {
      expect(validateOAuthCliRequest({ provider: "grok", method: "POST", rest: "/xai/v1/chat/completions", userAgent: ua })).toEqual({ ok: true });
    }
    expect(validateOAuthCliRequest({ provider: "grok", method: "POST", rest: "/xai/v1/chat/completions", userAgent: undefined })).toMatchObject({ ok: false, reason: "missing_user_agent" });
    for (const ua of ["node", "undici", "curl/8.5.0", "python-requests/2.31.0"]) {
      expect(validateOAuthCliRequest({ provider: "grok", method: "POST", rest: "/xai/v1/chat/completions", userAgent: ua })).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    }
    for (const ua of ["claude-cli/2.1.321", "codex_cli_rs/0.167.0", "kimi-code-cli/0.26.0"]) {
      expect(validateOAuthCliRequest({ provider: "grok", method: "POST", rest: "/xai/v1/chat/completions", userAgent: ua })).toMatchObject({ ok: false, reason: "client_mismatch" });
    }
  });

  test("kimi accepts official Kimi CLI UAs and rejects raw HTTP, missing UA, and other CLIs", () => {
    for (const ua of ["kimi-code-cli/0.26.0", "kimi-code/0.26.0", "kimi-cli/1.0.0", "KimiCLI/1.0.0", "kimi/0.26.0"]) {
      expect(validateOAuthCliRequest({ provider: "kimi", method: "POST", rest: "/v1/chat/completions", userAgent: ua })).toEqual({ ok: true });
    }
    expect(validateOAuthCliRequest({ provider: "kimi", method: "POST", rest: "/v1/chat/completions", userAgent: "" })).toMatchObject({ ok: false, reason: "missing_user_agent" });
    for (const ua of ["node", "undici", "curl/8.5.0", "python-requests/2.31.0"]) {
      expect(validateOAuthCliRequest({ provider: "kimi", method: "POST", rest: "/v1/chat/completions", userAgent: ua })).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    }
    for (const ua of ["claude-cli/2.1.321", "codex_cli_rs/0.167.0", "grok-shell/1.0.79"]) {
      expect(validateOAuthCliRequest({ provider: "kimi", method: "POST", rest: "/v1/chat/completions", userAgent: ua })).toMatchObject({ ok: false, reason: "client_mismatch" });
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

  test("realtime validation requires matching official CLI UA across all OAuth providers", () => {
    expect(validateOAuthRealtimeRequest("claude", "claude-cli/2.1.321")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("claude", undefined)).toMatchObject({ ok: false, reason: "missing_user_agent" });
    expect(validateOAuthRealtimeRequest("codex", "codex_cli_rs/0.167.0")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("codex", "T3 Code/0.178.0")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("codex", "codex_sdk_ts/0.178.0")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("codex", "node")).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    expect(validateOAuthRealtimeRequest("gemini", "antigravity/cli/1.5.20")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("gemini", "curl/8.5.0")).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    expect(validateOAuthRealtimeRequest("grok", "grok-shell/1.0.79 (linux; x86_64)")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("grok", "undici")).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
    expect(validateOAuthRealtimeRequest("kimi", "kimi-code-cli/0.26.0")).toEqual({ ok: true });
    expect(validateOAuthRealtimeRequest("kimi", "curl/8.5.0")).toMatchObject({ ok: false, reason: "non_cli_user_agent" });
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

    async function addApp(
      name: string,
      provider: GatewayProvider,
      style: GatewayApp["style"],
      target: GatewayApp["target"],
      opts: Partial<Pick<GatewayApp, "owner" | "namespace" | "consumer">> = {},
    ) {
      const minted = generateToken();
      await store.putApp({
        name,
        owner: opts.owner ?? "test",
        namespace: opts.namespace ?? "agents",
        provider,
        style,
        target,
        ...(opts.consumer !== undefined ? { consumer: opts.consumer } : {}),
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

    const claudeTok = await addApp("agents-claude", "claude", "anthropic", { kind: "pin", identity: "c1" });
    const codexTok = await addApp("agents-codex", "codex", "openai", { kind: "pin", identity: "x1" });
    const agyTok = await addApp("t3-gemini-pool", "gemini", "gemini", { kind: "pool", route: "antigravity" });
    const ultraTok = await addApp("agents-gemini-opencode", "gemini", "gemini", { kind: "pool", route: "google-ai-plan" });
    const grokTok = await addApp("agents-grok", "grok", "openai", { kind: "pin", identity: "g1" });
    const kimiTok = await addApp("agents-kimi", "kimi", "openai", { kind: "pin", identity: "k1" });
    const zaiTok = await addApp("specmark-zai", "zai", "anthropic", { kind: "pool" }, { owner: PRODUCT_APP_OWNER, namespace: "product", consumer: "specmark" });
    const productClaudeTok = await addApp("specmark-claude", "claude", "anthropic", { kind: "pool" }, { owner: PRODUCT_APP_OWNER, namespace: "agents", consumer: "specmark" });
    const productCodexNsTok = await addApp("fringefinance-codex", "codex", "openai", { kind: "pool" }, { owner: "ops", namespace: "product", consumer: "fringefinance" });
    const productPoolClaudeTok = await addApp("waltai-claude", "claude", "anthropic", { kind: "pool" }, { owner: "ops", namespace: "agents", consumer: "waltai" });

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
    return {
      app,
      metrics,
      upstreamCalls,
      tokens: {
        claudeTok,
        codexTok,
        agyTok,
        ultraTok,
        grokTok,
        kimiTok,
        zaiTok,
        productClaudeTok,
        productCodexNsTok,
        productPoolClaudeTok,
      },
    };
  }

  test("genuine official CLI traffic (incl. T3 Code, codex_sdk_ts, grok, kimi, t3-gemini-pool) passes cleanly without altering User-Agent", async () => {
    const h = await harness();

    const cl = await h.app.fetch(new Request("http://gw.test/agents-claude/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.claudeTok}`, "user-agent": "claude-cli/2.1.321 (external, cli)", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", messages: [] }),
    }));
    expect(cl.status).toBe(200);

    const cx = await h.app.fetch(new Request("http://gw.test/agents-codex/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.codexTok}`, "user-agent": "codex_cli_rs/0.167.0 (Linux)", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    }));
    expect(cx.status).toBe(200);

    const cxT3 = await h.app.fetch(new Request("http://gw.test/agents-codex/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.codexTok}`, "user-agent": "T3 Code/0.178.0", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    }));
    expect(cxT3.status).toBe(200);

    const cxSdk = await h.app.fetch(new Request("http://gw.test/agents-codex/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.codexTok}`, "user-agent": "codex_sdk_ts/0.178.0", "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.4", input: "hi" }),
    }));
    expect(cxSdk.status).toBe(200);

    const agy = await h.app.fetch(new Request("http://gw.test/t3-gemini-pool/v1internal:generateContent", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.agyTok}`, "user-agent": "antigravity/cli/1.5.20 (aidev_client; os_type=linux)", "content-type": "application/json" },
      body: JSON.stringify({ project: "client-proj", model: "gemini-2.5-pro", request: { contents: [] } }),
    }));
    expect(agy.status).toBe(200);

    const ultra = await h.app.fetch(new Request("http://gw.test/agents-gemini-opencode/v1beta/interactions", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.ultraTok}`, "user-agent": "opencode/2.5.1", "content-type": "application/json" },
      body: JSON.stringify({ model: "gemini-3-pro", input: "hi" }),
    }));
    expect(ultra.status).toBe(200);

    const gr = await h.app.fetch(new Request("http://gw.test/agents-grok/xai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.grokTok}`, "user-agent": "grok-shell/1.0.79 (linux; x86_64)", "content-type": "application/json" },
      body: JSON.stringify({ model: "grok-4.7", messages: [] }),
    }));
    expect(gr.status).toBe(200);

    const km = await h.app.fetch(new Request("http://gw.test/agents-kimi/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.kimiTok}`, "user-agent": "kimi-code-cli/0.26.0", "content-type": "application/json" },
      body: JSON.stringify({ model: "kimi-for-coding", messages: [] }),
    }));
    expect(km.status).toBe(200);

    expect(h.upstreamCalls.length).toBe(8);
    expect(h.upstreamCalls[5]!.ua).toBe("opencode/2.5.1");
    expect(h.upstreamCalls[6]!.ua).toBe("grok-shell/1.0.79 (linux; x86_64)");
    expect(h.upstreamCalls[7]!.ua).toBe("kimi-code-cli/0.26.0");
  });

  test("API-key providers remain open to product apps and non-CLI callers", async () => {
    const h = await harness();
    const res = await h.app.fetch(new Request("http://gw.test/specmark-zai/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.zaiTok}`, "user-agent": "undici", "content-type": "application/json" },
      body: JSON.stringify({ model: "glm-5", messages: [] }),
    }));
    expect(res.status).toBe(200);
    expect(h.upstreamCalls.length).toBe(1);
  });

  test("product/non-CLI apps are rejected with 403 disallowed_app even with forged CLI User-Agents", async () => {
    const h = await harness();

    // 1. Product app with PRODUCT_APP_OWNER in agents namespace forging claude-cli UA
    const r1 = await h.app.fetch(new Request("http://gw.test/specmark-claude/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.productClaudeTok}`, "user-agent": "claude-cli/2.1.100 (external, cli)", "content-type": "application/json" },
      body: "{}",
    }));
    expect(r1.status).toBe(403);
    expect(r1.headers.get("x-ais-gateway-error")).toBe("official_cli_required");
    expect(((await r1.json()) as { error: { code: string } }).error.code).toBe("official_cli_required");

    // 2. Product app in product namespace forging codex_sdk_ts UA
    const r2 = await h.app.fetch(new Request("http://gw.test/fringefinance-codex/v1/responses", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.productCodexNsTok}`, "user-agent": "codex_sdk_ts/0.178.0", "content-type": "application/json" },
      body: "{}",
    }));
    expect(r2.status).toBe(403);
    expect(r2.headers.get("x-ais-gateway-error")).toBe("official_cli_required");

    // 3. Manually registered product pool app in agents namespace forging claude-cli UA
    const r3 = await h.app.fetch(new Request("http://gw.test/waltai-claude/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.productPoolClaudeTok}`, "user-agent": "claude-cli/2.1.100", "content-type": "application/json" },
      body: "{}",
    }));
    expect(r3.status).toBe(403);
    expect(r3.headers.get("x-ais-gateway-error")).toBe("official_cli_required");

    expect(h.upstreamCalls.length).toBe(0);
    const rendered = h.metrics.render();
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="claude",reason="disallowed_app"} 2');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="codex",reason="disallowed_app"} 1');
  });

  test("raw HTTP, missing UA, client-mismatch, and v1beta->v1internal fail closed with 403 BEFORE fetch and increment ais_gateway_blocked_non_cli_total", async () => {
    const h = await harness();

    // 1. Missing UA on Claude
    const r1 = await h.app.fetch(new Request("http://gw.test/agents-claude/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.claudeTok}`, "content-type": "application/json" },
      body: "{}",
    }));
    expect(r1.status).toBe(403);
    expect(r1.headers.get("x-ais-gateway-error")).toBe("official_cli_required");
    expect(((await r1.json()) as { error: { code: string } }).error.code).toBe("official_cli_required");

    // 2. Raw HTTP callers on Codex
    for (const ua of ["node", "undici", "curl/8.5.0", "python-requests/2.31.0"]) {
      const r = await h.app.fetch(new Request("http://gw.test/agents-codex/v1/responses", {
        method: "POST",
        headers: { authorization: `Bearer ${h.tokens.codexTok}`, "user-agent": ua, "content-type": "application/json" },
        body: "{}",
      }));
      expect(r.status).toBe(403);
      expect(r.headers.get("x-ais-gateway-error")).toBe("official_cli_required");
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("official_cli_required");
    }

    // 3. Client mismatch on Claude (codex UA)
    const r3 = await h.app.fetch(new Request("http://gw.test/agents-claude/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.claudeTok}`, "user-agent": "codex_cli_rs/0.167.0", "content-type": "application/json" },
      body: "{}",
    }));
    expect(r3.status).toBe(403);
    expect(r3.headers.get("x-ais-gateway-error")).toBe("official_cli_required");

    // 4. Protocol switch: v1beta -> v1internal on Gemini Antigravity pool (even with antigravity UA!)
    const r4 = await h.app.fetch(new Request("http://gw.test/t3-gemini-pool/v1beta/models/gemini-2.5-pro:generateContent", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.agyTok}`, "user-agent": "antigravity/cli/1.5.20", "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    }));
    expect(r4.status).toBe(403);
    expect(r4.headers.get("x-ais-gateway-error")).toBe("official_cli_required");
    expect(((await r4.json()) as { error: { reason: string } }).error.reason).toBe("official_cli_required");

    // 5. Raw HTTP on Grok and Kimi
    const r5 = await h.app.fetch(new Request("http://gw.test/agents-grok/xai/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.grokTok}`, "user-agent": "undici", "content-type": "application/json" },
      body: "{}",
    }));
    expect(r5.status).toBe(403);
    expect(r5.headers.get("x-ais-gateway-error")).toBe("official_cli_required");

    const r6 = await h.app.fetch(new Request("http://gw.test/agents-kimi/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${h.tokens.kimiTok}`, "user-agent": "curl/8.5.0", "content-type": "application/json" },
      body: "{}",
    }));
    expect(r6.status).toBe(403);
    expect(r6.headers.get("x-ais-gateway-error")).toBe("official_cli_required");

    // Zero upstream fetches occurred for any blocked request!
    expect(h.upstreamCalls.length).toBe(0);

    // Prometheus metrics seeded and incremented with exact labels {provider,reason}
    const rendered = h.metrics.render();
    expect(rendered).toContain("# TYPE ais_gateway_blocked_non_cli_total counter");
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="claude",reason="missing_user_agent"} 1');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="claude",reason="client_mismatch"} 1');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="codex",reason="non_cli_user_agent"} 4');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="gemini",reason="protocol_switch"} 1');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="grok",reason="non_cli_user_agent"} 1');
    expect(rendered).toContain('ais_gateway_blocked_non_cli_total{provider="kimi",reason="non_cli_user_agent"} 1');
    for (const provider of CLI_GUARDED_OAUTH_PROVIDERS) {
      for (const reason of BLOCKED_NON_CLI_REASONS) {
        expect(rendered).toContain(`ais_gateway_blocked_non_cli_total{provider="${provider}",reason="${reason}"}`);
      }
    }
  });

  test("gateway-internal meta routes (/ais/app) remain accessible without a CLI User-Agent", async () => {
    const h = await harness();
    const res = await h.app.fetch(new Request("http://gw.test/agents-claude/ais/app", {
      method: "GET",
      headers: { authorization: `Bearer ${h.tokens.claudeTok}`, "user-agent": "curl/8.5.0" },
    }));
    expect(res.status).toBe(200);
  });
});
