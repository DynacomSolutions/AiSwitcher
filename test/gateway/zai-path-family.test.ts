import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createGatewayApp, type GatewayDeps } from "../../src/gateway/app.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import { effectiveStyle, routeFor } from "../../src/gateway/routes.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";

// Z.ai serves OpenAI and Anthropic with one key. A zai app of either style must route a request by its path family.
const NOW = new Date("2026-11-29T10:00:00.000Z");
const OPENAI_BASE = "https://api.z.ai/api/coding/paas/v4";
const ANTHROPIC_BASE = "https://api.z.ai/api/anthropic";

class CapturingStore extends MemoryGatewayStore {
  readonly written: UsageRow[] = [];
  override async appendUsage(rows: UsageRow[]): Promise<void> {
    this.written.push(...rows);
    await super.appendUsage(rows);
  }
}

const app = (name: string, style: GatewayApp["style"]): GatewayApp => ({
  name,
  owner: "o",
  namespace: "ns",
  provider: "zai",
  style,
  target: { kind: "pool" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
});

const sseChunk = (d: unknown): string => `data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`;
const OPENAI_SSE = [
  sseChunk({ id: "c1", model: "glm-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "hi" } }] }),
  sseChunk({ id: "c1", model: "glm-fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 21, completion_tokens: 8 } }),
  sseChunk("[DONE]"),
].join("");
const ANTHROPIC_JSON = JSON.stringify({ type: "message", model: "glm-fixture", stop_reason: "end_turn", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 12, output_tokens: 34 } });

let store: CapturingStore;
let ledger: LedgerBuffer;
let urls: string[];
let reply: () => Response;
let deps: GatewayDeps;
let tokens: Record<string, string>;
let origInfo: typeof console.info;

async function addApp(a: GatewayApp): Promise<void> {
  await store.putApp(a);
  const t = generateToken();
  await store.addToken({ app: a.name, prefix: t.prefix, hash: t.hash, createdAt: NOW.toISOString() });
  tokens[a.name] = t.token;
}

beforeEach(() => {
  store = new CapturingStore();
  ledger = new LedgerBuffer(store, { max: 1000, flushMs: 3_600_000 });
  urls = [];
  tokens = {};
  origInfo = console.info;
  console.info = () => {};
  deps = {
    sleep: async () => {},
    store,
    ledger,
    creds: { get: async (_p: string, identity: string) => ({ identity, accessToken: "SYNTHETIC_FIXTURE-zai-key-0001" }) } as unknown as GatewayDeps["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["a"],
    fetch: (async (input: string | URL | Request) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return reply();
    }) as typeof fetch,
    now: () => NOW,
    metrics: noopMetrics,
    log: () => {},
  };
});

afterEach(async () => {
  console.info = origInfo;
  await ledger.close();
});

async function post(name: string, path: string, body: unknown): Promise<Response> {
  const res = await createGatewayApp(deps).request(`http://gw.test/${name}${path}`, { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${tokens[name]}` } });
  const bytes = await res.arrayBuffer();
  return new Response(bytes, { status: res.status, headers: res.headers });
}
const rows = async (): Promise<UsageRow[]> => {
  await ledger.flush();
  return store.written;
};

describe("zai effective style", () => {
  test("a POST of a chat or messages path picks its family; everything else keeps the app style", () => {
    for (const appStyle of ["openai", "anthropic"] as const) {
      expect(effectiveStyle("zai", appStyle, "POST", "/chat/completions")).toBe("openai");
      expect(effectiveStyle("zai", appStyle, "POST", "/v1/chat/completions/")).toBe("openai");
      expect(effectiveStyle("zai", appStyle, "POST", "/v1/messages")).toBe("anthropic");
      expect(effectiveStyle("zai", appStyle, "post", "/v1/messages/count_tokens")).toBe("anthropic");
      // Odd spellings classify like routeFor does: decoded, lower case, `;...` removed.
      for (const odd of ["/Chat/Completions", "/chat/completions;x", "/%63hat/completions", "/v1/CHAT/completions"]) expect(effectiveStyle("zai", appStyle, "POST", odd)).toBe("openai");
      for (const odd of ["/V1/Messages", "/v1/messages;x", "/v1/%6dessages", "/v1/MESSAGES/count_tokens"]) expect(effectiveStyle("zai", appStyle, "POST", odd)).toBe("anthropic");
      expect(effectiveStyle("zai", appStyle, "GET", "/models")).toBe(appStyle);
      expect(effectiveStyle("zai", appStyle, "GET", "/v1/chat/completions")).toBe(appStyle);
      expect(effectiveStyle("zai", appStyle, "POST", "/v1/other")).toBe(appStyle);
    }
    // Other providers never change style (kimi apps keep one style).
    expect(effectiveStyle("kimi", "anthropic", "POST", "/v1/chat/completions")).toBe("anthropic");
    expect(effectiveStyle("claude", "anthropic", "POST", "/v1/chat/completions")).toBe("anthropic");
  });

  test("both styles list the models at the one vendor path (the OpenAI-compatible base)", () => {
    for (const style of ["anthropic", "openai"] as const) {
      for (const path of ["/models", "/v1/models"]) expect(routeFor("zai", style, "GET", path)).toMatchObject({ kind: "upstream", url: `${OPENAI_BASE}/models`, models: "list" });
      expect(routeFor("zai", style, "GET", "/models/glm-fixture")).toMatchObject({ kind: "upstream", url: `${OPENAI_BASE}/models/glm-fixture`, models: "one" });
    }
  });

  test("an Anthropic-style zai app: GET /models and /v1/models reach the vendor model list with the app's own upstream key, and the list is the vendor's", async () => {
    await addApp(app("zai-anthropic", "anthropic"));
    const sent: { url: string; authorization: string | null }[] = [];
    deps = {
      ...deps,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        sent.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, authorization: new Headers(init?.headers).get("authorization") });
        return Response.json({ object: "list", data: [{ id: "glm-fixture-a" }, { id: "glm-fixture-b" }] });
      }) as typeof fetch,
    };
    for (const path of ["/models", "/v1/models"]) {
      const res = await createGatewayApp(deps).request(`http://gw.test/zai-anthropic${path}`, { headers: { authorization: `Bearer ${tokens["zai-anthropic"]}`, "anthropic-version": "2023-06-01" } });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: { id: string }[] }).data.map((m) => m.id)).toEqual(["glm-fixture-a", "glm-fixture-b"]);
    }
    expect(sent.map((s) => s.url)).toEqual([`${OPENAI_BASE}/models`, `${OPENAI_BASE}/models`]);
    expect(sent.every((s) => s.authorization === "Bearer SYNTHETIC_FIXTURE-zai-key-0001")).toBe(true);
    // The gateway token of the app never goes upstream.
    expect(sent.some((s) => s.authorization?.includes(tokens["zai-anthropic"]!))).toBe(false);
  });

});

// Spellings that must classify the same way in routeFor (upstream base) and effectiveStyle (usage tap, error shape).
const SPELLINGS = [
  "/chat/completions", "/v1/chat/completions", "/chat/completions/", "/v1/chat/completions/", "//chat//completions", "/v1//chat//completions//",
  "/Chat/Completions", "/CHAT/COMPLETIONS", "/%43HAT/completions", "/%63hat/%43ompletions", "/%2563hat/completions", "/%252563hat/completions",
  "/chat/completions;x", "/chat/completions/;x", "/chat/completions/;x/", "/chat/completions/%3B/", "/chat/completions/%3bx/", "/v1/chat/completions//;a//",
  "/chat/completions/;a/;b/", "/chat/completions/;a/;b", "/%3Bx/chat/completions", "/;x/chat/completions", "/v1;a/chat/completions", "/v1/;a/chat/completions",
  "/v1/messages", "/V1/Messages", "/v1/messages/", "/v1/messages;x", "/v1/messages/;x/", "/v1/messages/%3B/", "/v1/%6dessages", "/v1/messages/count_tokens",
  "/v1/messages/count_tokens/", "/v1/MESSAGES/Count_Tokens", "/v1/messages/count_tokens/;x/", "/v1/messages//;a//", "/v1/other", "/v1/chat/completions/extra",
  "/chat/completions/%2e", "/chat/completions/%2F", "/v1/chat/completions%00", "/v1/messages%3Bx/",
];

describe("zai base family and usage tap come from one classification", () => {
  for (const appStyle of ["anthropic", "openai"] as const) {
    test(`${appStyle} app: the route base and the style agree for every spelling`, () => {
      expect(SPELLINGS.length).toBeGreaterThanOrEqual(30);
      for (const path of SPELLINGS) {
        const style = effectiveStyle("zai", appStyle, "POST", path);
        const route = routeFor("zai", style, "POST", path);
        const openaiBase = route?.kind === "upstream" && route.url.startsWith(OPENAI_BASE);
        // A chat route is the OpenAI base with the openai tap. Anything else goes to the base of its style: the app's own, or Anthropic for a messages path.
        const baseFamily = openaiBase ? "openai" : style;
        expect({ path, style, baseFamily }).toEqual({ path, style, baseFamily: style });
        if (openaiBase) expect({ path, style }).toEqual({ path, style: "openai" });
        // The other way: a style that differs from the app's can only come from a path whose route agrees with it.
        if (style !== appStyle) expect({ path, openaiBase }).toEqual({ path, openaiBase: style === "openai" });
        // A GET never changes the style.
        expect(effectiveStyle("zai", appStyle, "GET", path)).toBe(appStyle);
      }
    });
  }
});

describe("zai chat completions on an Anthropic-style app", () => {
  for (const path of ["/chat/completions", "/v1/chat/completions"]) {
    test(`POST ${path} goes to the OpenAI base; SSE passes through unchanged and the openai-chat tap records usage`, async () => {
      await addApp(app("agents-zai", "anthropic"));
      reply = () => new Response(OPENAI_SSE, { headers: { "content-type": "text/event-stream" } });
      const res = await post("agents-zai", path, { model: "glm-fixture", stream: true, messages: [{ role: "user", content: "hi" }] });
      expect(res.status).toBe(200);
      expect(urls).toEqual([`${OPENAI_BASE}/chat/completions`]);
      expect(await res.text()).toBe(OPENAI_SSE);
      const r = await rows();
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ app: "agents-zai", provider: "zai", status: "ok", httpStatus: 200, streamed: true, inputTokens: 21, outputTokens: 8, stopReason: "stop" });
    });
  }

  for (const path of ["/Chat/Completions", "/chat/completions;x", "/%63hat/completions", "/v1/CHAT/completions"]) {
    test(`POST ${path} goes to the OpenAI base and records usage with the openai-chat tap`, async () => {
      await addApp(app("agents-zai", "anthropic"));
      reply = () => new Response(OPENAI_SSE, { headers: { "content-type": "text/event-stream" } });
      const res = await post("agents-zai", path, { model: "glm-fixture", stream: true, messages: [{ role: "user", content: "hi" }] });
      expect(res.status).toBe(200);
      expect(urls).toEqual([`${OPENAI_BASE}/chat/completions`]);
      expect(await res.text()).toBe(OPENAI_SSE);
      const r = await rows();
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ status: "ok", inputTokens: 21, outputTokens: 8, stopReason: "stop" });
    });
  }

  for (const path of ["/chat/completions/;x/", "/chat/completions/%3B/", "/v1/chat/completions//;a//"]) {
    test(`POST ${path} goes to the OpenAI base and records 21/8 tokens (no ledger bypass)`, async () => {
      await addApp(app("agents-zai", "anthropic"));
      reply = () => new Response(OPENAI_SSE, { headers: { "content-type": "text/event-stream" } });
      const res = await post("agents-zai", path, { model: "glm-fixture", stream: true, messages: [{ role: "user", content: "hi" }] });
      expect(res.status).toBe(200);
      expect(urls).toEqual([`${OPENAI_BASE}/chat/completions`]);
      expect(await res.text()).toBe(OPENAI_SSE);
      const r = await rows();
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ status: "ok", inputTokens: 21, outputTokens: 8, stopReason: "stop" });
    });
  }

  test("an error answer for a chat request has the OpenAI shape", async () => {
    await addApp(app("agents-zai", "anthropic"));
    const res = await createGatewayApp(deps).request("http://gw.test/agents-zai/v1/chat/completions", { method: "POST", body: "{}", headers: { authorization: "Bearer SYNTHETIC_FIXTURE-bad-token" } });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { type?: string; error: { type: string } };
    expect(body.type).toBeUndefined();
    expect(body.error.type).toBeDefined();
  });

  test("POST /v1/messages on the same app still goes to the Anthropic base with the anthropic tap", async () => {
    await addApp(app("agents-zai", "anthropic"));
    reply = () => new Response(ANTHROPIC_JSON, { headers: { "content-type": "application/json" } });
    const res = await post("agents-zai", "/v1/messages", { model: "glm-fixture", messages: [{ role: "user", content: "hi" }] });
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${ANTHROPIC_BASE}/v1/messages`]);
    const r = await rows();
    expect(r[0]).toMatchObject({ status: "ok", inputTokens: 12, outputTokens: 34, stopReason: "end_turn" });
  });
});

describe("zai on an OpenAI-style app", () => {
  test("chat completions are unchanged: OpenAI base, openai-chat tap", async () => {
    await addApp(app("t3-zai-org-openai", "openai"));
    reply = () => new Response(OPENAI_SSE, { headers: { "content-type": "text/event-stream" } });
    const res = await post("t3-zai-org-openai", "/chat/completions", { model: "glm-fixture", stream: true, messages: [] });
    expect(res.status).toBe(200);
    expect(urls).toEqual([`${OPENAI_BASE}/chat/completions`]);
    expect(await res.text()).toBe(OPENAI_SSE);
    expect((await rows())[0]).toMatchObject({ inputTokens: 21, outputTokens: 8, stopReason: "stop" });
  });

  for (const path of ["/V1/Messages", "/v1/messages;x", "/v1/%6dessages"]) {
    test(`POST ${path} reaches the Anthropic base with the anthropic tap`, async () => {
      await addApp(app("t3-zai-org-openai", "openai"));
      reply = () => new Response(ANTHROPIC_JSON, { headers: { "content-type": "application/json" } });
      await post("t3-zai-org-openai", path, { model: "glm-fixture", messages: [] });
      expect(urls).toEqual([`${ANTHROPIC_BASE}${path}`]);
      expect((await rows())[0]).toMatchObject({ inputTokens: 12, outputTokens: 34, stopReason: "end_turn" });
    });
  }

  test("POST /v1/messages reaches the Anthropic base with the anthropic tap", async () => {
    await addApp(app("t3-zai-org-openai", "openai"));
    reply = () => new Response(ANTHROPIC_JSON, { headers: { "content-type": "application/json" } });
    await post("t3-zai-org-openai", "/v1/messages", { model: "glm-fixture", messages: [] });
    expect(urls).toEqual([`${ANTHROPIC_BASE}/v1/messages`]);
    expect((await rows())[0]).toMatchObject({ inputTokens: 12, outputTokens: 34 });
  });
});
