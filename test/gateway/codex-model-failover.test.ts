import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { UNSUPPORTED_MODEL_HOLD_MS, createGatewayApp, isUnsupportedModelBody, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const T0 = new Date("2026-12-25T10:00:00.000Z");

const mkApp = (name: string, target: GatewayApp["target"]): GatewayApp => ({
  name,
  owner: "o",
  namespace: "agents",
  consumer: "agents",
  provider: "codex",
  style: "openai",
  target,
  state: "active",
  createdAt: T0.toISOString(),
});

const liveUsage = (u: number): PoolUsage => ({
  status: "live",
  maxUtilization: u,
  capturedAt: T0.toISOString(),
  windows: [{ label: "weekly", utilization: u, resetsAt: new Date(T0.getTime() + 3_600_000).toISOString() }],
});

const enc = (s: string) => new TextEncoder().encode(s);

describe("isUnsupportedModelBody", () => {
  test("matches Codex/OpenAI unsupported-model JSON and plain-text errors case-insensitively", () => {
    expect(isUnsupportedModelBody(enc(JSON.stringify({ detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." })))).toBe(true);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "model_not_found", message: "The model does not exist" } })))).toBe(true);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "UNSUPPORTED_MODEL", message: "Not allowed" } })))).toBe(true);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { message: "Your account does not have access to model gpt-6.3-astra" } })))).toBe(true);
    expect(isUnsupportedModelBody(enc("The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."))).toBe(true);
  });

  test("does not match normal client validation 400s", () => {
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "invalid_request_error", message: "Invalid parameter: temperature must be between 0 and 2" } })))).toBe(false);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } })))).toBe(false);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ detail: "Malformed JSON body" })))).toBe(false);
    expect(isUnsupportedModelBody(enc("Bad Request: missing required field input"))).toBe(false);
    expect(isUnsupportedModelBody(enc(""))).toBe(false);
  });
});

describe("Codex pool unsupported-model failover and model-cache preference", () => {
  let clock: number;
  let store: MemoryGatewayStore;
  let ledger: LedgerBuffer;
  let deps: GatewayDeps;
  let gw: ReturnType<typeof createGatewayApp>;
  let readings: Record<string, PoolUsage | undefined>;
  let calls: Array<{ login: string; path: string; model?: string }>;
  let failovers: Array<{ app: string; reason: string }>;
  let handler: (login: string, path: string, model: string | undefined) => Response | Promise<Response>;
  let tokens: Record<string, string>;

  beforeEach(() => {
    clock = T0.getTime();
    readings = { a: liveUsage(10), b: liveUsage(20) };
    calls = [];
    failovers = [];
    tokens = {};
    handler = () => Response.json({ id: "resp-ok", model: "gpt-6.3-astra", usage: { input_tokens: 1, output_tokens: 1 } });
    store = new MemoryGatewayStore();
    ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
    deps = {
      sleep: async () => {},
      store,
      ledger,
      creds: {
        get: async (_p: string, id: string) => ({ identity: id, accessToken: `tok-${id}-SYNTHETIC_FIXTURE`, accountId: `acct-${id}` }),
        refreshAfter401: async () => {
          throw new Error("unused");
        },
      } as unknown as GatewayDeps["creds"],
      usageFor: async (_p, id) => readings[id],
      poolMembers: async () => ["a", "b"],
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const login = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer tok-", "").replace("-SYNTHETIC_FIXTURE", "");
        let model: string | undefined;
        if (init?.body && typeof init.body !== "string") {
          try {
            const bytes = init.body instanceof Uint8Array ? init.body : new Uint8Array(init.body as ArrayBuffer);
            const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { model?: unknown };
            if (typeof parsed.model === "string") model = parsed.model;
          } catch {
            // ignore
          }
        } else if (typeof init?.body === "string") {
          try {
            const parsed = JSON.parse(init.body) as { model?: unknown };
            if (typeof parsed.model === "string") model = parsed.model;
          } catch {
            // ignore
          }
        }
        calls.push({ login, path: u.pathname, ...(model ? { model } : {}) });
        return handler(login, u.pathname, model);
      }) as typeof fetch,
      now: () => new Date(clock),
      metrics: { ...noopMetrics, failover: (app: string, reason: string) => failovers.push({ app, reason }) },
      log: () => {},
    };
    gw = createGatewayApp(deps);
  });

  afterEach(async () => {
    await ledger.close();
  });

  const addApp = async (name: string, target: GatewayApp["target"]) => {
    await store.putApp(mkApp(name, target));
    const t = generateToken();
    await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: T0.toISOString() });
    tokens[name] = t.token;
  };

  const postResponse = (app: string, model: string) =>
    gw.request(`http://gw.test/${app}/responses`, {
      method: "POST",
      body: JSON.stringify({ model, input: "hi" }),
      headers: { authorization: `Bearer ${tokens[app]}`, "content-type": "application/json", "user-agent": "codex_cli_rs/0.167.0" },
    });

  const getModels = (app: string) =>
    gw.request(`http://gw.test/${app}/models?client_version=0.1.0`, {
      headers: { authorization: `Bearer ${tokens[app]}`, "user-agent": "codex_cli_rs/0.167.0" },
    });

  test("fails over immediately on unsupported-model 400, holds only that model on member 1, and lets other models keep using member 1", async () => {
    await addApp("codex-pool", { kind: "pool" });
    handler = (login, _path, model) => {
      if (login === "a" && model === "gpt-6.3-astra") {
        return Response.json(
          { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
          { status: 400 },
        );
      }
      return Response.json({ id: `ok-${login}-${model}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // 1. First request tries `a` (lower usage), gets 400 unsupported model, fails over to `b` -> 200.
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a", "b"]);
    expect(failovers).toEqual([{ app: "codex-pool", reason: "unsupported_model" }]);

    // 2. Subsequent gpt-6.3-astra request skips held `a` and goes straight to `b`.
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["b"]);

    // 3. Subsequent gpt-6.2-sol request can still use `a` (hold is model-scoped).
    calls = [];
    const r3 = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(r3.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a"]);

    // 4. After the hold expires, `a` is eligible again.
    clock += UNSUPPORTED_MODEL_HOLD_MS + 1;
    calls = [];
    const r4 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r4.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a", "b"]);
  });

  test("normal 400 validation error does not trigger failover or hold", async () => {
    await addApp("codex-pool", { kind: "pool" });
    handler = () => Response.json({ error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } }, { status: 400 });

    const r1 = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(r1.status).toBe(400);
    expect(calls.map((c) => c.login)).toEqual(["a"]);
    expect(failovers).toEqual([]);

    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(r2.status).toBe(400);
    expect(calls.map((c) => c.login)).toEqual(["a"]);
  });

  test("all pool members reject model as unsupported -> returns 400 cleanly without infinite retry", async () => {
    await addApp("codex-pool", { kind: "pool" });
    handler = () =>
      Response.json(
        { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
        { status: 400 },
      );

    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);
    expect(calls.map((c) => c.login)).toEqual(["a", "b"]);
    expect(await r1.text()).toContain("not supported when using Codex");

    // Next request while every member holds unsupported_model also returns 400 (never 429).
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("single-identity pinned app returns 400 directly without retry", async () => {
    await addApp("codex-pin", { kind: "pin", identity: "a" });
    handler = () =>
      Response.json(
        { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
        { status: 400 },
      );

    const res = await postResponse("codex-pin", "gpt-6.3-astra");
    expect(res.status).toBe(400);
    expect(calls.map((c) => c.login)).toEqual(["a"]);
    expect(failovers).toEqual([]);
  });

  test("prefers cached capable member from models-cache up front; falls back cleanly when cache is cold", async () => {
    await addApp("codex-pool", { kind: "pool" });
    handler = (login, path, model) => {
      if (path.endsWith("/models")) {
        const slugs = login === "b" ? ["gpt-6.2-sol", "gpt-6.3-astra"] : ["gpt-6.2-sol"];
        return Response.json({ models: slugs.map((slug, priority) => ({ slug, priority })) });
      }
      return Response.json({ id: `ok-${login}-${model}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Cold cache: normal least-used selection picks `a` first.
    const cold = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(cold.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a"]);

    // Warm the per-member models cache via GET /models.
    calls = [];
    const listed = await getModels("codex-pool");
    expect(listed.status).toBe(200);

    // Warm cache: `b` advertises gpt-6.3-astra and `a` does not -> pool prefers `b` up front even though `a` has lower usage.
    calls = [];
    const warm = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(warm.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["b"]);

    // For gpt-6.2-sol (advertised by both `a` and `b`), normal least-used selection still picks `a`.
    calls = [];
    const shared = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(shared.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a"]);
  });
});
