import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import http2, { type Http2Server } from "node:http2";
import net, { type AddressInfo } from "node:net";
import {
  classifyPermissionDenied,
  decodeGrpcMessage,
  extractSetupVoice,
  GEMINI_LIVE_MAX_DIAGNOSTIC_CHARS,
  GEMINI_STREAM_VOICE_DEFAULT,
  isGeminiLiveInvalidModelError,
  isGeminiLiveTextOnlyModelError,
  normalizeGeminiLiveModel,
  redactGrpcMessage,
  resetGeminiLiveDrain,
  resolveGeminiStreamVoice,
} from "../../src/gateway/gemini-live-bridge.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";
import { startGateway, type GatewayHooks } from "../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const WS_KEY = Buffer.from("sixteen-byte-key").toString("base64");

let h2Server: Http2Server;
let h2Port: number;
let upstreamRequests: number;
let credReads: number;
let gateways: Array<{ stop(): Promise<void> }>;
let store: MemoryGatewayStore;

const geminiApp: GatewayApp = {
  name: "gem-live",
  owner: "o",
  namespace: "agents", consumer: "agents",
  provider: "gemini",
  style: "gemini",
  target: { kind: "pool" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
};

async function boot(
  tokenOut: { value: string },
  overrides: { app?: GatewayApp } = {},
): Promise<{ port: number; stop(): Promise<void> }> {
  const app = overrides.app ?? geminiApp;
  await store.putApp(app);
  const t = generateToken();
  tokenOut.value = t.token;
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: app.createdAt });

  const hooks: GatewayHooks = {
    host: "127.0.0.1",
    noHeartbeat: true,
    refreshBackend: new MemoryRefreshBackend(),
    migrate: async () => undefined,
    openStore: () => store,
    creds: {
      async get() {
        credReads += 1;
        return { accessToken: "oauth-SYNTHETIC_FIXTURE", projectId: "proj-1" };
      },
      async refreshAfter401() {
        credReads += 1;
        return { accessToken: "oauth-refreshed-SYNTHETIC_FIXTURE", projectId: "proj-1" };
      },
      async markBlocked() {},
      async loggedOut() {
        return false;
      },
    } as unknown as GatewayHooks["creds"],
    geminiLive: {
      endpoint: `http://127.0.0.1:${h2Port}`,
    },
  };

  const gw = await startGateway({ port: 0, host: "127.0.0.1", adminToken: ADMIN } as never, hooks);
  gateways.push(gw);
  return gw;
}

function connectAndCollect(
  url: string,
  headers?: Record<string, string>,
  protocols?: string | string[],
): Promise<{ frames: Array<Record<string, unknown>>; code: number; reason: string }> {
  const mergedHeaders =
    headers && Object.keys(headers).some((k) => k.toLowerCase() === "user-agent")
      ? headers
      : { "user-agent": "antigravity/cli/1.5.20 (SYNTHETIC)", ...headers };
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols ? ({ protocols, headers: mergedHeaders } as never) : ({ headers: mergedHeaders } as never));
    const frames: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        try {
          frames.push(JSON.parse(event.data) as Record<string, unknown>);
        } catch {
          // ignore non-json
        }
      }
    });
    ws.addEventListener("close", (event) => {
      resolve({ frames, code: event.code, reason: event.reason });
    });
    ws.addEventListener("error", () => {
      // wait for close when possible
    });
    setTimeout(() => reject(new Error("WebSocket close timeout")), 5_000);
  });
}

function rawUpgrade(port: number, path: string, headers: Record<string, string>): Promise<string> {
  const mergedHeaders = Object.keys(headers).some((k) => k.toLowerCase() === "user-agent")
    ? headers
    : { "User-Agent": "antigravity/cli/1.5.20 (SYNTHETIC)", ...headers };
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${WS_KEY}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(mergedHeaders).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      sock.write(lines.join("\r\n"));
    });
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n\r\n")) {
        sock.destroy();
        resolve(buf.slice(0, buf.indexOf("\r\n\r\n")));
      }
    });
    sock.on("error", reject);
  });
}

beforeEach(async () => {
  resetGeminiLiveDrain();
  upstreamRequests = 0;
  credReads = 0;
  gateways = [];
  store = new MemoryGatewayStore();
  h2Server = http2.createServer();
  h2Server.on("stream", (stream: http2.ServerHttp2Stream) => {
    upstreamRequests += 1;
    stream.respond({ ":status": 500 });
    stream.end();
  });
  await new Promise<void>((resolve) => h2Server.listen(0, "127.0.0.1", () => resolve()));
  h2Port = (h2Server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const gw of gateways) {
    await gw.stop().catch(() => {});
  }
  await new Promise<void>((resolve) => h2Server.close(() => resolve()));
});

describe("Gemini Live WebSocket-to-gRPC (HTTP/2) bridge", () => {
  for (const path of [
    "/v1beta/live",
    "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
  ]) {
    test(`fails closed with 1008 and 403 error frame on ${path} with zero upstream HTTP/2 or OAuth reads`, async () => {
      const token = { value: "" };
      const g = await boot(token);
      const closed = await connectAndCollect(`ws://127.0.0.1:${g.port}/gem-live${path}`, {
        authorization: `Bearer ${token.value}`,
      });
      expect(closed.code).toBe(1008);
      expect(closed.reason).toContain("disabled");
      expect(closed.frames).toEqual([
        {
          error: {
            code: 403,
            status: "PERMISSION_DENIED",
            message: "Gemini Live OAuth voice bridge is disabled: direct non-CLI OAuth voice requests are not permitted.",
          },
        },
      ]);
      expect(upstreamRequests).toBe(0);
      expect(credReads).toBe(0);
    });
  }

  test("gateway auth rejects missing/bad tokens and query string tokens with 401 and never echoes credential subprotocols", async () => {
    const token = { value: "" };
    const g = await boot(token);

    const noAuth = await rawUpgrade(g.port, "/gem-live/v1beta/live", {});
    expect(noAuth).toContain("401");

    const queryAuth = await rawUpgrade(g.port, `/gem-live/v1beta/live?key=${encodeURIComponent(token.value)}`, {});
    expect(queryAuth).toContain("401");

    const credSubproto = await rawUpgrade(g.port, "/gem-live/v1beta/live", {
      "Sec-WebSocket-Protocol": `gemini-api-key.${token.value}`,
    });
    expect(credSubproto).toContain("101");
    expect(credSubproto).not.toContain(token.value);
    expect(upstreamRequests).toBe(0);
    expect(credReads).toBe(0);
  });

  test("decodeGrpcMessage, classifyPermissionDenied, and redactGrpcMessage handle percent-encoding, secrets, and length cap", () => {
    expect(decodeGrpcMessage("Caller%20does%20not%20have%20permission")).toBe("Caller does not have permission");
    expect(decodeGrpcMessage("100% failed%20badly")).toBe("100% failed badly");

    expect(
      classifyPermissionDenied(
        "Caller%20does%20not%20have%20required%20permission%20to%20use%20project%20my-proj-123",
      ),
    ).toBe("project");
    expect(classifyPermissionDenied("Request%20had%20insufficient%20authentication%20scopes.")).toBe("scope");
    expect(classifyPermissionDenied("unsupported%20model%20requested")).toBe("model");
    expect(classifyPermissionDenied("service%20disabled%20for%20project")).toBe("project");
    expect(classifyPermissionDenied("unknown%20refusal")).toBe("other");

    const raw = encodeURIComponent(
      "Denied for alice@example.test on projects/secret-proj-42 using Bearer tok-SYNTHETIC_FIXTURE and ya29.abc-SYNTHETIC_FIXTURE trace a1b2c3d4e5f6071890ab id 987654321 uuid 12345678-1234-1234-1234-123456789abc",
    );
    const redacted = redactGrpcMessage(raw, "secret-proj-42");
    expect(redacted).not.toContain("alice@example.test");
    expect(redacted).not.toContain("secret-proj-42");
    expect(redacted).not.toContain("SYNTHETIC_FIXTURE");
    expect(redacted).not.toContain("a1b2c3d4e5f6071890ab");
    expect(redacted).not.toContain("987654321");
    expect(redacted).not.toContain("12345678-1234-1234-1234-123456789abc");
    expect(redacted).toContain("<email>");
    expect(redacted).toContain("<project>");
    expect(redacted).toContain("<token>");
    expect(redacted).toContain("<id>");
    expect(redacted).toContain("<number>");

    const longInput = "permission denied because ".repeat(20);
    const capped = redactGrpcMessage(longInput);
    expect(capped.length).toBeLessThanOrEqual(GEMINI_LIVE_MAX_DIAGNOSTIC_CHARS);
    expect(capped.endsWith("...")).toBe(true);
  });

  test("normalizeGeminiLiveModel and gRPC 3 error classifiers handle bare and qualified model IDs", () => {
    expect(normalizeGeminiLiveModel("proactive-observer-v10")).toBe("models/proactive-observer-v10");
    expect(normalizeGeminiLiveModel("models/proactive-observer-v10")).toBe("models/proactive-observer-v10");
    expect(normalizeGeminiLiveModel("projects/p/locations/global/publishers/google/models/m")).toBe(
      "projects/p/locations/global/publishers/google/models/m",
    );
    expect(normalizeGeminiLiveModel("publishers/google/models/m")).toBe("publishers/google/models/m");
    expect(normalizeGeminiLiveModel("locations/global/models/m")).toBe("locations/global/models/m");
    expect(normalizeGeminiLiveModel("  ")).toBe("");

    expect(
      isGeminiLiveInvalidModelError("Field%20BidiGenerateContentSetup.model%20has%20an%20invalid%20value.%20invalid%20model"),
    ).toBe(true);
    expect(isGeminiLiveInvalidModelError("This model only supports text output.")).toBe(false);
    expect(isGeminiLiveTextOnlyModelError("This%20model%20only%20supports%20text%20output.")).toBe(true);
    expect(isGeminiLiveTextOnlyModelError("invalid model")).toBe(false);
  });

  test("extractSetupVoice defaults to Fola, passes all 10 Antigravity voices verbatim, and maps legacy public-API aliases", () => {
    expect(GEMINI_STREAM_VOICE_DEFAULT).toBe("Fola");
    expect(extractSetupVoice({})).toBe("Fola");
    expect(
      extractSetupVoice({
        generationConfig: {
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "   " } } },
        },
      }),
    ).toBe("Fola");

    const realVoices = ["Fola", "Arlo", "Cleo", "Finn", "Gero", "Lora", "Neno", "Olin", "Tari", "Zephyr"];
    for (const voice of realVoices) {
      expect(
        extractSetupVoice({
          generationConfig: {
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        }),
      ).toBe(voice);
      expect(resolveGeminiStreamVoice(voice)).toBe(voice);
    }

    const legacyMap: Record<string, string> = {
      Puck: "Finn",
      puck: "Finn",
      Charon: "Neno",
      Fenrir: "Arlo",
      Aoede: "Cleo",
      Kore: "Fola",
    };
    for (const [legacy, expected] of Object.entries(legacyMap)) {
      expect(
        extractSetupVoice({
          generation_config: {
            speech_config: { voice_config: { prebuilt_voice_config: { voice_name: legacy } } },
          },
        }),
      ).toBe(expected);
      expect(resolveGeminiStreamVoice(legacy)).toBe(expected);
    }

    for (const protoKey of ["constructor", "__proto__", "toString"]) {
      expect(resolveGeminiStreamVoice(protoKey)).toBe(protoKey);
      expect(
        extractSetupVoice({
          generationConfig: {
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: protoKey } } },
          },
        }),
      ).toBe(protoKey);
    }
  });
});
