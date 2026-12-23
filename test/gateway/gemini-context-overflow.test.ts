import { describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { contextOverflowError, GEMINI_INTERACTIONS_URL, isGenericInvalidInput, MODELS_DEV_CATALOG_URL } from "../../src/gateway/gemini-interactions.ts";
import { geminiErrorShape } from "../../src/gateway/gemini-wire.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

/** The overflow pattern of OpenCode 2.6.0 for Gemini-style text (the regex list `ba` of the binary). */
const OPENCODE_OVERFLOW = /input token count.*exceeds the maximum/i;
const GENERIC = { error: { code: 400, message: "Invalid input received.", status: "INVALID_ARGUMENT" } };
const GENERIC_BYTES = JSON.stringify(GENERIC);

const model = (limit?: { context?: number; output?: number }) => ({ name: "Gemini 4 Neon", tool_call: true, modalities: { output: ["text"] }, ...(limit ? { limit } : {}) });
const catalog = (limit?: { context?: number; output?: number }) => ({ google: { models: { "gemini-4-neon": model(limit) } } });

const turn = (promptTokens: number): Response =>
  new Response(
    [
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "ok" } },
      { event_type: "step.stop", index: 0 },
      { event_type: "interaction.completed", interaction: { id: "ix-1", status: "completed", usage: { total_input_tokens: promptTokens, total_output_tokens: 2 } } },
    ].map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

const bad = (text = GENERIC_BYTES): Response => new Response(text, { status: 400, headers: { "content-type": "application/json" } });

const NATIVE = JSON.stringify({ model: "gemini-4-neon", input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }], stream: true, store: false });
const PUBLIC = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] });

async function rig(upstream: Array<() => Response>, cat: unknown = catalog({ context: 1_000_000, output: 60_000 })) {
  const store = new MemoryGatewayStore();
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "agents", consumer: "agents", provider: "gemini", style: "gemini", target: { kind: "pool", route: "google-ai-plan" }, state: "active", createdAt: "2026-12-01T00:00:00.000Z" };
  await store.putApp(app);
  const t = generateToken();
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: "2026-12-01T00:00:00.000Z" });
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const logs: string[] = [];
  const queue = [...upstream];
  const deps: GatewayDeps = {
    store,
    ledger,
    creds: {
      get: async (_p, identity) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, geminiRoute: "google-ai-plan" }),
      refreshAfter401: async (_p, identity) => ({ identity, accessToken: `tok-${identity}-new-SYNTHETIC_FIXTURE`, geminiRoute: "google-ai-plan" }),
      geminiRouteOf: async () => "google-ai-plan",
    },
    usageFor: async () => ({ status: "unavailable", windows: [], quotaUnknown: true, error: "unknown", capturedAt: "2026-12-01T00:00:00.000Z" }),
    poolMembers: async () => ["ultra-1"],
    fetch: (async (url: string | URL | Request) => {
      if (String(url) === MODELS_DEV_CATALOG_URL) return Response.json(cat);
      if (String(url) !== GEMINI_INTERACTIONS_URL) return new Response("unexpected", { status: 500 });
      const next = queue.shift();
      return next ? next() : new Response("no answer queued", { status: 500 });
    }) as unknown as typeof fetch,
    now: () => new Date("2026-12-12T00:00:00.000Z"),
    metrics: noopMetrics,
    log: (line) => logs.push(line),
  };
  const hono = createGatewayApp(deps);
  const headers = (session: string) => ({ "x-goog-api-key": t.token, "content-type": "application/json", "x-opencode-session-id": session, "user-agent": "opencode/2.5.1" });
  const native = (session = "ses_synthetic_a") => hono.request("/gem/v1beta/interactions", { method: "POST", headers: headers(session), body: NATIVE });
  const translated = (session = "ses_synthetic_a") => hono.request("/gem/v1beta/models/gemini-4-neon:generateContent", { method: "POST", headers: headers(session), body: PUBLIC });
  return { native, translated, logs, store };
}

describe("Google AI Ultra context overflow (generic 400 mapped to an overflow text)", () => {
  for (const path of ["native", "translated"] as const) {
    test(`${path}: a generic 400 after a near-limit turn of the same conversation becomes a context-overflow 400 that OpenCode matches`, async () => {
      const r = await rig([() => turn(990_000), () => bad()]);
      const first = await r[path]();
      expect(first.status).toBe(200);
      await first.text();
      const second = await r[path]();
      expect(second.status).toBe(400);
      const body = (await second.json()) as { error: { code: number; status: string; message: string } };
      expect(body.error.code).toBe(400);
      expect(body.error.status).toBe("INVALID_ARGUMENT");
      expect(body.error.message).toMatch(OPENCODE_OVERFLOW);
      expect(body.error.message).toContain("990000");
      expect(body.error.message).toContain("1000000");
      expect(body.error.message).toContain("Invalid input received.");
    });

    test(`${path}: no mapping when no count was measured for this conversation`, async () => {
      const r = await rig([() => bad()]);
      const res = await r[path]();
      expect(res.status).toBe(400);
      expect((await res.json()) as unknown).toEqual(GENERIC);
    });

    test(`${path}: no mapping when the count of ANOTHER conversation was the high one`, async () => {
      const r = await rig([() => turn(990_000), () => bad()]);
      await (await r[path]("ses_synthetic_a")).text();
      const res = await r[path]("ses_synthetic_b");
      expect((await res.json()) as unknown).toEqual(GENERIC);
    });

    test(`${path}: no mapping when the last count plus the output limit is under the input limit`, async () => {
      const r = await rig([() => turn(100_000), () => bad()]);
      await (await r[path]()).text();
      const res = await r[path]();
      expect(res.status).toBe(400);
      expect((await res.json()) as unknown).toEqual(GENERIC);
    });

    test(`${path}: no mapping when the model list gives no limit`, async () => {
      for (const limit of [undefined, { context: 1_000_000 }, { output: 60_000 }]) {
        const r = await rig([() => turn(990_000), () => bad()], catalog(limit));
        await (await r[path]()).text();
        const res = await r[path]();
        expect((await res.json()) as unknown).toEqual(GENERIC);
      }
    });

    test(`${path}: another 400 text from Google is relayed unchanged, however high the count`, async () => {
      const other = { error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" } };
      const r = await rig([() => turn(990_000), () => bad(JSON.stringify(other))]);
      await (await r[path]()).text();
      const res = await r[path]();
      expect(res.status).toBe(400);
      expect((await res.json()) as unknown).toEqual(other);
    });
  }

  for (const path of ["native", "translated"] as const) {
    const stored = (session: string, input: number, status = "ok") => ({
      ts: "2026-12-11T00:00:00.000Z", app: "gem", provider: "gemini" as const, identity: "ultra-1", model: "gemini-4-neon", inputTokens: input, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0,
      status, httpStatus: status === "ok" ? 200 : 400, latencyMs: 5, streamed: true, sessionKey: session, routeKind: "model" as const,
    });
    test(`${path}: a fresh gateway reads the last count of the conversation from the ledger and maps the generic 400`, async () => {
      const r = await rig([() => bad()]);
      await r.store.appendUsage([stored("ses_synthetic_a", 990_000)]);
      const res = await r[path]();
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toMatch(OPENCODE_OVERFLOW);
      expect(body.error.message).toContain("990000");
    });

    test(`${path}: no ledger row for the conversation (or another conversation, or a failed row only) relays Google's error unchanged`, async () => {
      const r = await rig([() => bad(), () => bad()]);
      await r.store.appendUsage([stored("ses_synthetic_b", 990_000), stored("ses_synthetic_a", 990_000, "rejected")]);
      expect((await (await r[path]()).json()) as unknown).toEqual(GENERIC);
      expect((await (await r[path]("ses_synthetic_c")).json()) as unknown).toEqual(GENERIC);
    });

    test(`${path}: a ledger read that fails relays Google's error unchanged`, async () => {
      const r = await rig([() => bad()]);
      r.store.lastPromptTokens = async () => { throw new Error("db down"); };
      expect((await (await r[path]()).json()) as unknown).toEqual(GENERIC);
    });
  }

  test("isGenericInvalidInput accepts only the exact 400 INVALID_ARGUMENT text", () => {
    const enc = new TextEncoder();
    expect(isGenericInvalidInput(400, enc.encode(GENERIC_BYTES))).toBe(true);
    expect(isGenericInvalidInput(429, enc.encode(GENERIC_BYTES))).toBe(false);
    expect(isGenericInvalidInput(400, enc.encode(JSON.stringify({ error: { ...GENERIC.error, status: "FAILED_PRECONDITION" } })))).toBe(false);
    expect(isGenericInvalidInput(400, enc.encode(JSON.stringify({ error: { ...GENERIC.error, message: "Invalid input received. More." } })))).toBe(false);
    expect(isGenericInvalidInput(400, enc.encode("not json"))).toBe(false);
  });

  test("contextOverflowError needs all three facts and an overflow", () => {
    expect(contextOverflowError({ lastPromptTokens: 10, inputTokenLimit: 100 })).toBeUndefined();
    expect(contextOverflowError({ lastPromptTokens: 10, outputTokenLimit: 5 })).toBeUndefined();
    expect(contextOverflowError({ inputTokenLimit: 100, outputTokenLimit: 5 })).toBeUndefined();
    expect(contextOverflowError({ lastPromptTokens: 95, inputTokenLimit: 100, outputTokenLimit: 5 })).toBeUndefined();
    expect(contextOverflowError({ lastPromptTokens: 96, inputTokenLimit: 100, outputTokenLimit: 5 })?.error.message).toMatch(OPENCODE_OVERFLOW);
  });
});

describe("Gemini 4xx log line", () => {
  test("geminiErrorShape keeps the status word and the detail types only", () => {
    const body = new TextEncoder().encode(JSON.stringify({ error: { code: 400, message: "private words about a prompt", status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "X", metadata: { a: "b" } }, { "@type": "free text with spaces" }] } }));
    expect(geminiErrorShape(body)).toEqual({ status: "INVALID_ARGUMENT", detailTypes: ["type.googleapis.com/google.rpc.ErrorInfo"] });
    expect(geminiErrorShape(new TextEncoder().encode("nope"))).toEqual({ detailTypes: [] });
  });

  test("a Google 4xx writes one structured line with status, error status and detail types, and no text", async () => {
    const withDetails = JSON.stringify({ error: { code: 400, message: "private prompt words SYNTHETIC_FIXTURE", status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest" }] } });
    const r = await rig([() => bad(withDetails)]);
    await (await r.native()).text();
    const lines = r.logs.filter((l) => l.includes("gemini_upstream_4xx"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "gemini_upstream_4xx", http: 400, status: "INVALID_ARGUMENT", detailTypes: ["type.googleapis.com/google.rpc.BadRequest"] });
    expect(lines[0]).not.toContain("private prompt words");
  });
});
