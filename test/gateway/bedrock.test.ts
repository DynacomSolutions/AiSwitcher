import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialCache, GatewayCredentialError, loadRegistryFor } from "../../src/gateway/credentials.ts";
import { bedrockAdapter, bedrockBaseFor, bedrockMantleBase, bedrockModelFromPath, bedrockRuntimeBase } from "../../src/gateway/providers/bedrock.ts";
import { adapterFor, type PreparedRequest, type ProviderCredential, type RequestRefusal } from "../../src/gateway/providers/index.ts";
import type { PreparedStreamRequest } from "../../src/gateway/providers/shared.ts";
import { routeFor } from "../../src/gateway/routes.ts";
import { estimateCost, UsageTap } from "../../src/gateway/usage.ts";
import { BEDROCK_REGION, bedrockFingerprint, isBedrockRegion, parseBedrockKey } from "../../src/identities/bedrock-key.ts";
import { AWS_BEDROCK_MODEL_PRICES, estimateBedrockTokenCost } from "../../src/identities/model-pricing.ts";

/** AWS Bedrock gateway provider: both endpoints, strict region check, Bearer auth, key store reading and usage. Every key is synthetic. */

const KEY = "SYNTHETIC_FIXTURE-bedrock-key-0001";
const cred = (region: unknown, accessToken = KEY): ProviderCredential => ({ identity: "id1", accessToken, ...(region === undefined ? {} : { region: region as string }) });
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const prepCred = (style: "openai" | "anthropic", rest: string, credential: ProviderCredential, search = "", body?: Uint8Array): PreparedRequest | RequestRefusal | undefined =>
  bedrockAdapter.prepare!({ cred: credential, style, method: "POST", rest, search, body });
const prep = (style: "openai" | "anthropic", rest: string, region = "us-east-1", search = "", body?: Uint8Array): PreparedRequest | RequestRefusal | undefined => prepCred(style, rest, cred(region), search, body);

describe("bedrock adapter: endpoints", () => {
  test("openai style goes to the Mantle endpoint of the credential's region", () => {
    const out = prep("openai", "/chat/completions", "us-west-2", "", enc("{}")) as PreparedRequest;
    expect(out.url).toBe("https://bedrock-mantle.us-west-2.api.aws/v1/chat/completions");
    expect(prep("openai", "/responses", "eu-west-1") as PreparedRequest).toMatchObject({ url: "https://bedrock-mantle.eu-west-1.api.aws/v1/responses" });
    expect(prep("openai", "/models", "ap-southeast-1") as PreparedRequest).toMatchObject({ url: "https://bedrock-mantle.ap-southeast-1.api.aws/v1/models" });
  });

  test("a client that puts /v1 in its own base path is not sent /v1/v1", () => {
    expect((prep("openai", "/v1/chat/completions") as PreparedRequest).url).toBe("https://bedrock-mantle.us-east-1.api.aws/v1/chat/completions");
    expect((prep("openai", "/v1/models") as PreparedRequest).url).toBe("https://bedrock-mantle.us-east-1.api.aws/v1/models");
  });

  test("anthropic style goes to the native Bedrock Runtime endpoint, path and query unchanged", () => {
    for (const op of ["converse", "converse-stream", "invoke", "invoke-with-response-stream"]) {
      const rest = `/model/anthropic.claude-sonnet-4-5-v1%3A0/${op}`;
      const out = prep("anthropic", rest, "us-east-1", "?x=1", enc("{}")) as PreparedRequest;
      expect(out.url).toBe(`https://bedrock-runtime.us-east-1.amazonaws.com${rest}?x=1`);
      expect(out.body).toEqual(enc("{}"));
    }
  });

  test("each style serves its own paths only", () => {
    expect(prep("anthropic", "/chat/completions")).toBeUndefined();
    expect(prep("anthropic", "/model/x/delete")).toBeUndefined();
    expect(prep("anthropic", "/foundation-models")).toBeUndefined();
    expect(prep("openai", "/model/x/converse")).toBeUndefined();
    expect(prep("openai", "/other")).toBeUndefined();
  });

  test("bases and the static shape", () => {
    expect(bedrockMantleBase("us-east-1")).toBe("https://bedrock-mantle.us-east-1.api.aws/v1");
    expect(bedrockRuntimeBase("eu-central-1")).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com");
    expect(bedrockBaseFor("openai", "us-east-1")).toContain("bedrock-mantle");
    expect(() => bedrockBaseFor("gemini", "us-east-1")).toThrow(/bedrock.*gemini/);
    expect(() => adapterFor("bedrock").upstreamBase("gemini")).toThrow(/bedrock.*gemini/);
    // The static base is a shape only: it never names a real region.
    expect(adapterFor("bedrock").upstreamBase("openai")).not.toContain("us-");
  });

  test("the model of a native path is decoded; an openai-style path names none", () => {
    expect(bedrockModelFromPath("/model/anthropic.claude-sonnet-4-5-v1%3A0/converse")).toBe("anthropic.claude-sonnet-4-5-v1:0");
    expect(bedrockModelFromPath("/model/us.amazon.ergo-1.0/invoke?x=1")).toBe("us.amazon.ergo-1.0");
    expect(bedrockModelFromPath("/chat/completions")).toBeUndefined();
    expect(bedrockModelFromPath("/model/%E0%A4%A/converse")).toBeUndefined();
  });

  test("prepareStream resolves regional endpoints for large streamed bodies on both styles and refuses bad regions", () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc("{}"));
        c.close();
      },
    });
    const mantle = bedrockAdapter.prepareStream!({ cred: cred("us-west-2"), style: "openai", method: "POST", rest: "/v1/responses", search: "", body: stream }) as PreparedStreamRequest;
    expect(mantle.url).toBe("https://bedrock-mantle.us-west-2.api.aws/v1/responses");
    expect(mantle.body).toBe(stream);
    expect(mantle.fault()).toBeUndefined();

    const runtime = bedrockAdapter.prepareStream!({ cred: cred("eu-central-1"), style: "anthropic", method: "POST", rest: "/model/us.amazon.ergo-1.0/converse", search: "?a=1", body: stream }) as PreparedStreamRequest;
    expect(runtime.url).toBe("https://bedrock-runtime.eu-central-1.amazonaws.com/model/us.amazon.ergo-1.0/converse?a=1");
    expect(runtime.body).toBe(stream);
    expect(runtime.fault()).toBeUndefined();

    expect(bedrockAdapter.prepareStream!({ cred: cred("us-east-1"), style: "openai", method: "POST", rest: "/model/x/converse", search: "", body: stream })).toBeUndefined();
    const bad = bedrockAdapter.prepareStream!({ cred: cred("evil.example"), style: "openai", method: "POST", rest: "/chat/completions", search: "", body: stream }) as RequestRefusal;
    expect(bad.refuse.slug).toBe("invalid_region");
  });
});

describe("bedrock adapter: strict region check (SSRF and host injection)", () => {
  const BAD: unknown[] = [
    undefined,
    "",
    "evil.example",
    "us-east-1.evil.example",
    "us-east-1@evil.example",
    "us-east-1/evil",
    "us-east-1:443",
    "us-east-1\nHost: evil.example",
    "us-east-1 ",
    " us-east-1",
    "US-EAST-1",
    "us-east-12",
    "us-east-",
    "useast1",
    "us_east_1",
    "../us-east-1",
    "us-east-1#x",
    "us-east-1?x",
    "x".repeat(100),
    "us-" + "a".repeat(40) + "-1",
    42,
    null,
    ["us-east-1"],
  ];
  test("every bad region is refused, never turned into a URL", () => {
    for (const region of BAD) {
      for (const style of ["openai", "anthropic"] as const) {
        const rest = style === "openai" ? "/chat/completions" : "/model/x/converse";
        const out = prepCred(style, rest, cred(region));
        expect([String(region), "refuse" in (out ?? {})]).toEqual([String(region), true]);
        expect((out as RequestRefusal).refuse.slug).toBe("invalid_region");
        expect(JSON.stringify(out)).not.toContain("evil");
      }
      expect(isBedrockRegion(region)).toBe(false);
    }
    expect(() => bedrockMantleBase("evil.example")).toThrow();
    expect(() => bedrockRuntimeBase("us-east-1/evil")).toThrow();
  });

  test("real region ids pass", () => {
    for (const region of ["us-east-1", "us-west-2", "eu-west-1", "eu-central-1", "ap-southeast-1", "ap-northeast-2", "us-gov-west-1", "ca-central-1", "sa-east-1", "eu-south-2"]) {
      expect(BEDROCK_REGION.test(region)).toBe(true);
      expect(((prep("openai", "/models", region) as PreparedRequest).url.match(/^https:\/\/bedrock-mantle\.([a-z0-9-]+)\.api\.aws\/v1\/models$/) ?? [])[1]).toBe(region);
    }
  });

  test("the host never comes from the client's request path", () => {
    const out = prep("openai", "//evil.example/chat/completions") as PreparedRequest | undefined;
    // Either refused as no Mantle path, or sent to the fixed host: never to another host.
    if (out) expect(new URL(out.url).hostname).toBe("bedrock-mantle.us-east-1.api.aws");
  });
});

describe("bedrock adapter: headers", () => {
  test("Bearer auth from the credential, never refreshable", () => {
    expect(bedrockAdapter.authHeaders(cred("us-east-1"), new Headers({ authorization: "Bearer SYNTHETIC_FIXTURE-gateway-token" }))).toEqual({ authorization: `Bearer ${KEY}` });
    expect(bedrockAdapter.refreshable).toBe(false);
  });

  test("the gateway token and every AWS signature part are stripped", () => {
    const strip = bedrockAdapter.stripRequestHeaders;
    for (const h of ["authorization", "x-api-key", "x-amz-security-token", "x-amz-date", "x-amz-content-sha256"]) expect(strip).toContain(h);
    expect(strip.every((h) => h === h.toLowerCase())).toBe(true);
  });

  test("usage style follows the endpoint and, on Mantle, the request path", () => {
    expect(bedrockAdapter.usageStyle("openai")).toBe("openai-chat");
    expect(bedrockAdapter.usageStyle("openai", "/chat/completions")).toBe("openai-chat");
    expect(bedrockAdapter.usageStyle("openai", "/responses")).toBe("openai-responses");
    expect(bedrockAdapter.usageStyle("openai", "/v1/responses")).toBe("openai-responses");
    expect(bedrockAdapter.usageStyle("anthropic")).toBe("bedrock");
    expect(bedrockAdapter.usageStyle("anthropic", "/model/x/converse")).toBe("bedrock");
  });
});

describe("bedrock model list", () => {
  test("the list is the Mantle list for both styles, asked at the member's region", () => {
    for (const style of ["openai", "anthropic"] as const) {
      const route = routeFor("bedrock", style, "GET", "/v1/models");
      expect(route).toMatchObject({ kind: "upstream", side: true, models: "list" });
    }
    const route = routeFor("bedrock", "openai", "GET", "/models/openai.gpt-oss-120b");
    expect(route).toMatchObject({ kind: "upstream", models: "one" });
    const url = (route as { url: string }).url;
    expect(bedrockAdapter.listRequest!(cred("eu-west-1"), url)).toEqual({ url: "https://bedrock-mantle.eu-west-1.api.aws/v1/models/openai.gpt-oss-120b", init: { method: "GET" } });
    expect(bedrockAdapter.listRequest!(cred("eu-west-1"), `${url.replace(/\/models.*/, "")}/models`)?.url).toBe("https://bedrock-mantle.eu-west-1.api.aws/v1/models");
    expect(bedrockAdapter.listRequest!(cred("evil.example"), url)).toBeUndefined();
  });
});

describe("bedrock key file and credential cache", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ais-bedrock-cred-"));
    const write = async (name: string, content: unknown): Promise<void> => {
      await mkdir(join(root, "bedrock", name), { recursive: true });
      await writeFile(join(root, "bedrock", name, "api-key.json"), typeof content === "string" ? content : JSON.stringify(content));
    };
    await write("good", { apiKey: KEY, region: "us-west-2" });
    await write("badregion", { apiKey: KEY, region: "evil.example" });
    await write("tomb", {});
    await write("garbage", "not json");
  });
  afterAll(async () => rm(root, { recursive: true, force: true }));
  const cache = (): CredentialCache => new CredentialCache({ resolveConfigDir: async (_p, identity) => join(root, "bedrock", identity) });

  test("a stored key and region become the credential", async () => {
    expect(await cache().get("bedrock", "good")).toEqual({ identity: "good", accessToken: KEY, region: "us-west-2" });
  });

  test("a key with an invalid region, a tombstone and a broken file are no credential", async () => {
    for (const name of ["badregion", "tomb", "garbage", "absent"]) {
      const err = await cache().get("bedrock", name).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(GatewayCredentialError);
      // A file that holds no usable key is a dead login: nothing is sent, and the pool drops the member.
      expect(["no-credential", "login-dead"]).toContain((err as GatewayCredentialError).code);
    }
    expect(await cache().loggedOut("bedrock", "tomb")).toBe(true);
    expect(await cache().loggedOut("bedrock", "good")).toBe(false);
  });

  test("the registry view is the account registry (identities.json), never the key folders: a retired entry stays listed as retired, a folder with no entry is no member", async () => {
    const registry = join(root, "identities.json");
    await writeFile(
      registry,
      JSON.stringify({
        version: 1,
        identities: [
          { name: "good", label: "Good", configDir: "~/x/good" },
          { name: "gone", label: "Gone", configDir: "~/x/gone", retired: true },
        ],
      }),
    );
    const file = await loadRegistryFor("bedrock", root, [registry]);
    expect(file.identities.map((i) => i.name)).toEqual(["good", "gone"]);
    expect(file.identities[0]!.configDir).toBe(join(root, "bedrock", "good"));
    expect(file.identities[1]!.retired).toBe(true);
    // `badregion`, `tomb` and `garbage` hold key folders but have no registry entry, so they are not members.
    expect(file.identities.map((i) => i.name)).not.toContain("badregion");
    // A missing registry lists nobody.
    expect((await loadRegistryFor("bedrock", root, [join(root, "absent.json")])).identities).toEqual([]);
  });

  test("registry-governed membership: a retired account is refused even while its folder holds a key, and a pool offers a login only while it holds a key", async () => {
    const registry = join(root, "members.json");
    await writeFile(
      registry,
      JSON.stringify({ version: 1, identities: [{ name: "good", label: "Good", configDir: "~/x/good" }, { name: "tomb", label: "Tomb", configDir: "~/x/tomb" }, { name: "badregion", label: "Bad", configDir: "~/x/bad", retired: true }] }),
    );
    const governed = new CredentialCache({ resolveIdentity: async (provider, name) => (await loadRegistryFor(provider, root, [registry])).identities.find((i) => i.name === name) });
    expect((await governed.get("bedrock", "good")).region).toBe("us-west-2");
    await expect(governed.get("bedrock", "badregion")).rejects.toBeInstanceOf(GatewayCredentialError);
    await expect(governed.get("bedrock", "stranger")).rejects.toBeInstanceOf(GatewayCredentialError);
    const { poolManagementCheck } = await import("../../src/gateway/serve.ts");
    const check = poolManagementCheck(governed);
    expect(await check("bedrock", "good")).toBe(true);
    expect(await check("bedrock", "tomb")).toBe(false);
  });

  test("parseBedrockKey and the fingerprint", () => {
    expect(parseBedrockKey(JSON.stringify({ apiKey: KEY, region: "us-east-1" }))).toEqual({ apiKey: KEY, region: "us-east-1" });
    expect(parseBedrockKey(JSON.stringify({ apiKey: "has space", region: "us-east-1" }))).toBeUndefined();
    expect(parseBedrockKey(JSON.stringify({ apiKey: KEY }))).toBeUndefined();
    expect(parseBedrockKey("[]")).toBeUndefined();
    expect(bedrockFingerprint(KEY)).toMatch(/^[0-9a-f]{16}$/);
    expect(bedrockFingerprint(KEY)).not.toContain(KEY);
  });
});

describe("bedrock usage extraction", () => {
  const tap = (style: "bedrock" | "openai-chat", contentType: string, chunks: Array<string | Uint8Array>): UsageTap => {
    const t = new UsageTap(style, contentType);
    for (const c of chunks) t.write(typeof c === "string" ? enc(c) : c);
    return t;
  };

  test("Converse body: the usage block, the stop reason and tool use", () => {
    const body = { output: { message: { content: [{ text: "hi" }, { toolUse: { toolUseId: "t1", name: "get_weather", input: {} } }] } }, stopReason: "tool_use", usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cacheReadInputTokens: 40, cacheWriteInputTokens: 10 } };
    const t = tap("bedrock", "application/json", [JSON.stringify(body)]);
    expect(t.result()).toEqual({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 10 });
    expect(t.status()).toBe("ok");
    expect(t.meta()).toEqual({ stopReason: "tool_use", toolCalls: 1, toolNames: ["get_weather"] });
  });

  test("InvokeModel of an Anthropic model: the Messages usage", () => {
    const t = tap("bedrock", "application/json", [JSON.stringify({ type: "message", model: "claude-synthetic", content: [], usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3 } })]);
    expect(t.result()).toMatchObject({ inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, model: "claude-synthetic" });
  });

  /** One AWS event-stream frame: prelude (total length, headers length, prelude CRC), a header, the payload, message CRC. The tap reads the lengths and the payload only. */
  const eventFrame = (payload: string, eventType = "event"): Uint8Array => {
    const name = Buffer.from(":event-type");
    const value = Buffer.from(eventType);
    const headers = Buffer.concat([Buffer.from([name.length]), name, Buffer.from([7, 0, value.length]), value]);
    const body = Buffer.from(payload);
    const total = 12 + headers.length + body.length + 4;
    const out = Buffer.alloc(total);
    out.writeUInt32BE(total, 0);
    out.writeUInt32BE(headers.length, 4);
    headers.copy(out, 12);
    body.copy(out, 12 + headers.length);
    return out;
  };
  /** The `InvokeModelWithResponseStream` chunk shape: the Anthropic stream event as base64 inside `{"bytes": ...}`. */
  const chunk = (event: unknown): Uint8Array => eventFrame(JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString("base64") }), "chunk");
  const EVENTSTREAM = "application/vnd.amazon.eventstream";

  test("ConverseStream: the usage in the metadata frame of a binary event stream, split anywhere in the byte stream", () => {
    const all = Buffer.concat([
      eventFrame(JSON.stringify({ contentBlockIndex: 0, delta: { text: "hi" } }), "contentBlockDelta"),
      eventFrame(JSON.stringify({ stopReason: "end_turn" }), "messageStop"),
      eventFrame(JSON.stringify({ metrics: { latencyMs: 5 }, usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13, cacheReadInputTokens: 2 } }), "metadata"),
    ]);
    // Byte by byte: the frame reader holds one partial frame and never loses a boundary.
    const t = new UsageTap("bedrock", EVENTSTREAM);
    for (let i = 0; i < all.length; i++) t.write(all.subarray(i, i + 1));
    expect(t.result()).toEqual({ inputTokens: 9, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 0 });
    expect(t.status()).toBe("ok");
    expect(t.meta().stopReason).toBe("end_turn");
  });

  test("InvokeModelWithResponseStream (Claude Code on Bedrock): base64 Anthropic events give the tokens and the stop reason", () => {
    const t = tap("bedrock", EVENTSTREAM, [
      chunk({ type: "message_start", message: { id: "msg_synthetic", type: "message", role: "assistant", model: "claude-synthetic", content: [], usage: { input_tokens: 1200, cache_read_input_tokens: 800, cache_creation_input_tokens: 300, output_tokens: 1 } } }),
      chunk({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      chunk({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } }),
      chunk({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_synthetic", name: "read_file", input: {} } }),
      chunk({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 57 } }),
      chunk({ type: "message_stop", "amazon-bedrock-invocationMetrics": { inputTokenCount: 1200, outputTokenCount: 57 } }),
    ]);
    // The short model name inside the event never replaces the Bedrock id of the request path.
    expect(t.result()).toEqual({ inputTokens: 1200, outputTokens: 57, cacheReadTokens: 800, cacheWriteTokens: 300 });
    expect(t.status()).toBe("ok");
    expect(t.meta()).toEqual({ stopReason: "tool_use", toolCalls: 1, toolNames: ["read_file"] });
  });

  test("InvokeModelWithResponseStream: frames split at any byte still give the same counts, and the cost uses the Bedrock id of the request", () => {
    const all = Buffer.concat([
      chunk({ type: "message_start", message: { model: "claude-synthetic", usage: { input_tokens: 1_000_000, output_tokens: 1 } } }),
      chunk({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 500_000 } }),
    ]);
    for (const size of [1, 7, 64, all.length]) {
      const t = new UsageTap("bedrock", EVENTSTREAM);
      for (let i = 0; i < all.length; i += size) t.write(all.subarray(i, i + size));
      expect(t.result()).toEqual({ inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    }
    const t = new UsageTap("bedrock", EVENTSTREAM);
    t.write(all);
    // The gateway prices counts with the model of the request path (counts.model is unset here, so the path model is used).
    const counts = { ...t.result(), model: "us.amazon.ergo-1.0" };
    expect(estimateCost("bedrock", counts)).toBeCloseTo(1.1 + 1.65, 6);
  });

  test("a broken length prefix ends the observation without an exception and keeps what was read", () => {
    const t = new UsageTap("bedrock", EVENTSTREAM);
    t.write(chunk({ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } }));
    t.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0]));
    t.write(chunk({ type: "message_delta", usage: { output_tokens: 9 } }));
    expect(t.result()).toMatchObject({ inputTokens: 5, outputTokens: 1 });
  });

  test("oversized Bedrock frames (>1 MiB) preserve both embedded usage and subsequent metadata frames", () => {
    const bigText = "z".repeat(1500 * 1024);
    // ConverseStream: >1 MiB contentBlockDelta followed by metadata frame with final usage.
    const converseAll = Buffer.concat([
      eventFrame(JSON.stringify({ contentBlockIndex: 0, delta: { text: bigText } }), "contentBlockDelta"),
      eventFrame(JSON.stringify({ stopReason: "end_turn" }), "messageStop"),
      eventFrame(JSON.stringify({ metrics: { latencyMs: 12 }, usage: { inputTokens: 450, outputTokens: 88, cacheReadInputTokens: 30, cacheWriteInputTokens: 15 } }), "metadata"),
    ]);
    const t1 = new UsageTap("bedrock", EVENTSTREAM);
    for (let i = 0; i < converseAll.length; i += 128 * 1024) t1.write(converseAll.subarray(i, i + 128 * 1024));
    expect(t1.result()).toEqual({ inputTokens: 450, outputTokens: 88, cacheReadTokens: 30, cacheWriteTokens: 15 });
    expect(t1.meta().stopReason).toBe("end_turn");

    // InvokeModelWithResponseStream: >1 MiB base64-wrapped Anthropic frame with embedded usage + subsequent message_delta frame.
    const invokeAll = Buffer.concat([
      chunk({ type: "message_start", message: { model: "claude-synthetic", content: [{ type: "text", text: bigText }], usage: { input_tokens: 900, cache_read_input_tokens: 200, output_tokens: 1 } } }),
      chunk({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 77 } }),
    ]);
    const t2 = new UsageTap("bedrock", EVENTSTREAM);
    for (let i = 0; i < invokeAll.length; i += 128 * 1024) t2.write(invokeAll.subarray(i, i + 128 * 1024));
    expect(t2.result()).toEqual({ inputTokens: 900, outputTokens: 77, cacheReadTokens: 200, cacheWriteTokens: 0 });
    expect(t2.meta().stopReason).toBe("end_turn");
  });

  test("Mantle (openai style) reads as Chat Completions", () => {
    const t = tap("openai-chat", "application/json", [JSON.stringify({ model: "openai.gpt-oss-120b", usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 8 } } })]);
    expect(t.result()).toMatchObject({ inputTokens: 12, outputTokens: 5, cacheReadTokens: 8, model: "openai.gpt-oss-120b" });
  });
});

describe("amazon ergo pricing", () => {
  const perMillion = (model: string): number | undefined => estimateBedrockTokenCost(model, 1_000_000, 1_000_000, 1_000_000, 1_000_000);
  test("the base id and the global profile cost the base rate", () => {
    for (const id of ["amazon.ergo-1.0", "global.amazon.ergo-1.0"]) {
      expect(AWS_BEDROCK_MODEL_PRICES[id]).toEqual({ usdPer1mInput: 1, usdPer1mOutput: 3, usdPer1mCacheRead: 0.03, usdPer1mCacheWrite: 1.25 });
      expect(perMillion(id)).toBeCloseTo(1 + 3 + 0.03 + 1.25, 6);
    }
  });
  test("the us profile costs 10 percent more and is not folded into the base entry", () => {
    expect(AWS_BEDROCK_MODEL_PRICES["us.amazon.ergo-1.0"]).toEqual({ usdPer1mInput: 1.1, usdPer1mOutput: 3.3, usdPer1mCacheRead: 0.033, usdPer1mCacheWrite: 1.375 });
    expect(perMillion("us.amazon.ergo-1.0")).toBeCloseTo((1 + 3 + 0.03 + 1.25) * 1.1, 6);
    expect(perMillion("US.Amazon.Ergo-1.0")).toBeCloseTo((1 + 3 + 0.03 + 1.25) * 1.1, 6);
  });
  test("the gateway prices a bedrock request with the Bedrock table", () => {
    const counts = { model: "us.amazon.ergo-1.0", inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    expect(estimateCost("bedrock", counts)).toBeCloseTo(1.1, 6);
    expect(estimateCost("bedrock", { ...counts, model: "global.amazon.ergo-1.0" })).toBeCloseTo(1, 6);
  });
});
