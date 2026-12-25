import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { GatewayCredentialError } from "../../src/gateway/credentials.ts";
import {
  MAX_UNSUPPORTED_MODEL_HOLDS,
  MAX_UNSUPPORTED_MODEL_NAME_LEN,
  UNSUPPORTED_MODEL_HOLD_MS,
  createGatewayApp,
  isUnsupportedModelBody,
  type GatewayDeps,
} from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const T0 = new Date("2026-12-25T10:00:00.000Z");

const mkApp = (name: string, target: GatewayApp["target"], reservePercent?: number): GatewayApp => ({
  name,
  owner: "o",
  namespace: "agents",
  consumer: "agents",
  provider: "codex",
  style: "openai",
  target,
  ...(reservePercent !== undefined ? { reservePercent } : {}),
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
    expect(isUnsupportedModelBody(enc(JSON.stringify({ detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." })), "gpt-6.3-astra")).toBe(true);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "model_not_found", param: "model", message: "The model does not exist" } })), "gpt-6.3-astra")).toBe(true);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "UNSUPPORTED_MODEL", message: "Not allowed: gpt-6.3-astra" } })), "gpt-6.3-astra")).toBe(true);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { message: "Your account does not have access to model gpt-6.3-astra" } })), "gpt-6.3-astra")).toBe(true);
    expect(isUnsupportedModelBody(enc("The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."), "gpt-6.3-astra")).toBe(true);
  });

  test("does not match normal client validation 400s, non-model Codex errors, or nested-param/other-model errors", () => {
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "invalid_request_error", message: "Invalid parameter: temperature must be between 0 and 2" } })), "gpt-6.2-sol")).toBe(false);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } })), "gpt-6.2-sol")).toBe(false);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ detail: "Malformed JSON body" })), "gpt-6.2-sol")).toBe(false);
    expect(isUnsupportedModelBody(enc("Bad Request: missing required field input"), "gpt-6.2-sol")).toBe(false);
    expect(isUnsupportedModelBody(enc(""), "gpt-6.2-sol")).toBe(false);
    // Non-model Codex errors must never match.
    expect(isUnsupportedModelBody(enc(JSON.stringify({ detail: "Tool 'image_generation' is not supported when using Codex with a ChatGPT account." })), "gpt-6.2-sol")).toBe(false);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ detail: "Parameter 'service_tier' is not supported when using Codex with a ChatGPT account." })), "gpt-6.2-sol")).toBe(false);
    // Nested param or error naming a different model must never match.
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "model_not_found", param: "tools[0].model", message: "The model 'other-tool-model' does not exist" } })), "gpt-6.2-sol")).toBe(false);
    expect(isUnsupportedModelBody(enc(JSON.stringify({ error: { code: "model_not_found", message: "The model 'other-model' does not exist" } })), "gpt-6.2-sol")).toBe(false);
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

  const addApp = async (name: string, target: GatewayApp["target"], reservePercent?: number) => {
    await store.putApp(mkApp(name, target, reservePercent));
    const t = generateToken();
    await store.addToken({ app: name, prefix: t.prefix, hash: t.hash, createdAt: T0.toISOString() });
    tokens[name] = t.token;
  };

  const postResponse = (app: string, model: string, extraHeaders?: Record<string, string>) =>
    gw.request(`http://gw.test/${app}/responses`, {
      method: "POST",
      body: JSON.stringify({ model, input: "hi" }),
      headers: { authorization: `Bearer ${tokens[app]}`, "content-type": "application/json", "user-agent": "codex_cli_rs/0.167.0", ...extraHeaders },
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

  test("all pool members reject model as unsupported -> returns 400 cleanly and probes one member for early recovery", async () => {
    await addApp("codex-pool", { kind: "pool" });
    let allowA = false;
    handler = (login, _path, model) => {
      if (allowA && login === "a") {
        return Response.json({ id: `ok-${login}-${model}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
      }
      return Response.json(
        { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
        { status: 400 },
      );
    };

    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);
    expect(calls.map((c) => c.login)).toEqual(["a", "b"]);
    expect(await r1.text()).toContain("not supported when using Codex");

    // Next request while every member holds unsupported_model probes exactly one member (oldest hold) and returns 400 if still rejected.
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(400);
    expect(calls).toHaveLength(1);

    // Once `a` recovers (e.g. plan upgrade), the single probe succeeds and releases its hold before the 10-minute TTL expires.
    allowA = true;
    calls = [];
    // Probe cycles oldest-held first; after r2 probed `a` or `b`, advancing by 2 calls at most reaches `a` (here `b` was held later so `a` is oldest on r2, then `b` on r3; let's verify recovery).
    const r3 = await postResponse("codex-pool", "gpt-6.3-astra");
    const r4 = r3.status === 200 ? r3 : await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r4.status).toBe(200);
  });

  test("bad-request 400 about nested param or non-model Codex feature never holds pool members for other apps", async () => {
    await addApp("codex-app-1", { kind: "pool" });
    await addApp("codex-app-2", { kind: "pool" });
    let appOneBad = true;
    handler = (login, _path, model) => {
      if (appOneBad) {
        return Response.json(
          { error: { code: "model_not_found", param: "tools[0].model", message: "The model 'bad-tool-model' does not exist" } },
          { status: 400 },
        );
      }
      return Response.json({ id: `ok-${login}-${model}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    const bad1 = await postResponse("codex-app-1", "gpt-6.2-sol");
    expect(bad1.status).toBe(400);
    expect(calls.map((c) => c.login)).toEqual(["a"]);
    expect(failovers).toEqual([]);

    // Second app's valid request for the same model still reaches `a` with no hold.
    appOneBad = false;
    calls = [];
    const ok2 = await postResponse("codex-app-2", "gpt-6.2-sol");
    expect(ok2.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a"]);
  });

  test("partial models cache does not treat unread member as incapable and preserves session affinity", async () => {
    await addApp("codex-pool", { kind: "pool" });
    await addApp("codex-pin-b", { kind: "pin", identity: "b" });
    readings = { a: liveUsage(1), b: liveUsage(95) };
    handler = (login, path, model) => {
      if (path.endsWith("/models")) {
        const slugs = ["gpt-6.2-sol", "gpt-6.3-astra"];
        return Response.json({ models: slugs.map((slug, priority) => ({ slug, priority })) });
      }
      return Response.json({ id: `ok-${login}-${model}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Warm ONLY `b`'s cache via pinned app GET /models; `a`'s cache stays unread (`undefined`).
    const listed = await getModels("codex-pin-b");
    expect(listed.status).toBe(200);

    // Usage balancing: `a` (1% usage, unread cache) must still be chosen over `b` (95% usage).
    calls = [];
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra", { session_id: "sess-affinity-1" });
    expect(r1.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a"]);

    // Session affinity: pinned session on `a` stays on `a` even though only `b`'s cache is populated.
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra", { session_id: "sess-affinity-1" });
    expect(r2.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a"]);
  });

  test("oversized model name is never stored in unsupported-model holds and hold count is bounded", async () => {
    await addApp("codex-pool", { kind: "pool" });
    const hugeModel = "m".repeat(MAX_UNSUPPORTED_MODEL_NAME_LEN + 50);
    handler = (login, _path, model) => {
      if (login === "a") {
        return Response.json(
          { detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.` },
          { status: 400 },
        );
      }
      return Response.json({ id: `ok-${login}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Oversized model fails over in-request, but is NOT cached in the hold map so next request still tries `a` first.
    const r1 = await postResponse("codex-pool", hugeModel);
    expect(r1.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a", "b"]);

    calls = [];
    const r2 = await postResponse("codex-pool", hugeModel);
    expect(r2.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a", "b"]);

    // Cap enforcement: exceeding MAX_UNSUPPORTED_MODEL_HOLDS evicts the oldest model hold.
    for (let i = 0; i <= MAX_UNSUPPORTED_MODEL_HOLDS; i++) {
      clock += 1;
      const res = await postResponse("codex-pool", `gpt-cap-${i}`);
      expect(res.status).toBe(200);
    }
    calls = [];
    // The very first model (`gpt-cap-0`) was evicted, so `a` is tried again before failing over to `b`.
    const evicted = await postResponse("codex-pool", "gpt-cap-0");
    expect(evicted.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["a", "b"]);
  });

  test("unsupported_model hold on member a + long credential hold on member b returns 502 credential error (never false weekly 429)", async () => {
    await addApp("codex-pool", { kind: "pool" });
    let failBCred = false;
    deps.creds = {
      get: async (_p: string, id: string) => {
        if (id === "b" && failBCred) {
          throw new GatewayCredentialError("login-dead", "codex", "b");
        }
        return { identity: id, accessToken: `tok-${id}-SYNTHETIC_FIXTURE`, accountId: `acct-${id}` };
      },
      refreshAfter401: async () => {
        throw new Error("unused");
      },
    } as unknown as GatewayDeps["creds"];
    gw = createGatewayApp(deps);

    handler = (login, _path, model) => {
      if (login === "a" && model === "gpt-6.3-astra") {
        return Response.json(
          { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
          { status: 400 },
        );
      }
      return Response.json({ id: `ok-${login}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Put `a` on unsupported_model hold and `b` on long credential hold during failover.
    failBCred = true;
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);

    // Next request: `a` is held for unsupported_model, `b` is held for cred -> must return 502 credential error, not 429 weekly limit.
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(502);
    expect(await r2.text()).toContain("logged out");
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

  test("all-held probe skips a member that also has an active credential hold and probes the live member instead", async () => {
    await addApp("codex-pool", { kind: "pool" });
    let failACred = false;
    deps.creds = {
      get: async (_p: string, id: string) => {
        if (id === "a" && failACred) {
          throw new GatewayCredentialError("login-dead", "codex", "a");
        }
        return { identity: id, accessToken: `tok-${id}-SYNTHETIC_FIXTURE`, accountId: `acct-${id}` };
      },
      refreshAfter401: async () => {
        throw new Error("unused");
      },
    } as unknown as GatewayDeps["creds"];
    gw = createGatewayApp(deps);

    let bUpgraded = false;
    handler = (login, _path, model) => {
      if (model === "gpt-6.3-astra" && !(login === "b" && bUpgraded)) {
        return Response.json(
          { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
          { status: 400 },
        );
      }
      return Response.json({ id: `ok-${login}-${model}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Put both `a` (oldest) and `b` on unsupported_model hold for gpt-6.3-astra.
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);

    // Log out `a` via a request on another model so `a` gets an active credential hold.
    failACred = true;
    const other = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(other.status).toBe(200);

    // Upgrade `b` and send gpt-6.3-astra: probe must skip logged-out `a` and succeed on `b` (never 502).
    bUpgraded = true;
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(200);
    expect(calls.map((c) => c.login)).toEqual(["b"]);
  });

  test("all-held probe skips a member inside a burst Retry-After hold and probes the other member instead", async () => {
    await addApp("codex-pool", { kind: "pool" });
    let burstA = false;
    handler = (login, _path, model) => {
      if (login === "a" && burstA) {
        return new Response("slow down", { status: 429, headers: { "retry-after": "30" } });
      }
      if (model === "gpt-6.3-astra") {
        return Response.json(
          { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
          { status: 400 },
        );
      }
      return Response.json({ id: `ok-${login}-${model}`, model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Put both `a` (oldest) and `b` on unsupported_model hold for gpt-6.3-astra.
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);

    // Trigger a 30s burst hold on `a` via another model (`a` fails over to `b` which succeeds).
    burstA = true;
    const other = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(other.status).toBe(200);

    // Next gpt-6.3-astra request must skip burst-held `a` and probe `b` (returning `b`'s 400, not `a`'s 429).
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(400);
    expect(calls.map((c) => c.login)).toEqual(["b"]);
  });

  test("all-held probe honours explicit reserve < 100 and refuses with 429 when all held members are above reserve", async () => {
    await addApp("codex-pool", { kind: "pool" }, 80);
    handler = (_login, _path, model) => {
      if (model === "gpt-6.3-astra") {
        return Response.json(
          { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
          { status: 400 },
        );
      }
      return Response.json({ id: "ok", model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Put both `a` and `b` on unsupported_model hold while below reserve.
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);

    // Raise both members above the 80% reserve: probe must not send upstream and must return 429.
    readings = { a: liveUsage(95), b: liveUsage(95) };
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(429);
    expect(calls).toEqual([]);

    // Lower `b` below reserve while keeping oldest-held `a` above reserve: probe must skip `a` and probe `b`.
    readings = { a: liveUsage(95), b: liveUsage(40) };
    calls = [];
    const r3 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r3.status).toBe(400);
    expect(calls.map((c) => c.login)).toEqual(["b"]);
  });

  test("all members held for unsupported_model and logged out returns 502 credential error (never false weekly 429)", async () => {
    await addApp("codex-pool", { kind: "pool" });
    let failAllCreds = false;
    deps.creds = {
      get: async (_p: string, id: string) => {
        if (failAllCreds) {
          throw new GatewayCredentialError("login-dead", "codex", id);
        }
        return { identity: id, accessToken: `tok-${id}-SYNTHETIC_FIXTURE`, accountId: `acct-${id}` };
      },
      refreshAfter401: async () => {
        throw new Error("unused");
      },
    } as unknown as GatewayDeps["creds"];
    gw = createGatewayApp(deps);

    handler = (_login, _path, model) => {
      if (model === "gpt-6.3-astra") {
        return Response.json(
          { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
          { status: 400 },
        );
      }
      return Response.json({ id: "ok", model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Put both `a` and `b` on unsupported_model hold while below usage limit (10% / 20%).
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);

    // Log out both members via another model so both carry active cred holds.
    failAllCreds = true;
    const other = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(other.status).toBe(502);

    // Next gpt-6.3-astra request must return 502 logged-out error, never a false weekly 429.
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(502);
    expect(await r2.text()).toContain("logged out");
    expect(calls).toEqual([]);
  });

  test("single-member pool held for unsupported_model and logged out returns 502 credential error (never false weekly 429)", async () => {
    await addApp("codex-pool", { kind: "pool" });
    let failCred = false;
    deps.poolMembers = async () => ["a"];
    deps.creds = {
      get: async (_p: string, id: string) => {
        if (failCred) {
          throw new GatewayCredentialError("login-dead", "codex", id);
        }
        return { identity: id, accessToken: `tok-${id}-SYNTHETIC_FIXTURE`, accountId: `acct-${id}` };
      },
      refreshAfter401: async () => {
        throw new Error("unused");
      },
    } as unknown as GatewayDeps["creds"];
    gw = createGatewayApp(deps);

    handler = (_login, _path, model) =>
      Response.json(
        { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
        { status: 400 },
      );

    // Put sole member `a` on unsupported_model hold.
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);

    // Log out `a` via another model so `a` also carries a cred hold.
    failCred = true;
    const other = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(other.status).toBe(502);

    // Next gpt-6.3-astra request must return 502 logged-out error, never a false weekly 429.
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(502);
    expect(await r2.text()).toContain("logged out");
    expect(calls).toEqual([]);
  });

  test("all members held for unsupported_model and in a burst hold returns short-retry 429 (never false weekly limit)", async () => {
    await addApp("codex-pool", { kind: "pool" });
    let burstAll = false;
    handler = (_login, _path, model) => {
      if (burstAll) {
        return new Response("slow down", { status: 429, headers: { "retry-after": "30" } });
      }
      if (model === "gpt-6.3-astra") {
        return Response.json(
          { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
          { status: 400 },
        );
      }
      return Response.json({ id: "ok", model, usage: { input_tokens: 1, output_tokens: 1 } });
    };

    // Put both `a` and `b` on unsupported_model hold.
    const r1 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r1.status).toBe(400);

    // Trigger a 30s burst hold on both `a` and `b` via another model.
    burstAll = true;
    const other = await postResponse("codex-pool", "gpt-6.2-sol");
    expect(other.status).toBe(429);

    // Next gpt-6.3-astra request must return a short-retry 429 (retry-after ~30s), not a weekly usage_limit_reached 429.
    calls = [];
    const r2 = await postResponse("codex-pool", "gpt-6.3-astra");
    expect(r2.status).toBe(429);
    expect(calls).toEqual([]);
    const retryAfter = Number(r2.headers.get("retry-after") ?? "0");
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    const bodyText = await r2.text();
    expect(bodyText).not.toContain("usage_limit_reached");
    expect(bodyText).not.toContain("weekly limit");
  });
});
