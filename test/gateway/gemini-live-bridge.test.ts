import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import http2, { type Http2Server, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";
import {
  decodeClientMessage,
  encodeGrpcFrame,
  encodeServerMessage,
  GrpcFrameSplitter,
} from "../../src/gateway/gemini-live-proto.ts";
import {
  GEMINI_LIVE_GRPC_PATH,
  isGeminiLiveHeld,
  resetGeminiLiveDrain,
} from "../../src/gateway/gemini-live-bridge.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";
import { startGateway, type GatewayHooks } from "../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT } from "../../src/identities/gemini-oauth.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const WS_KEY = Buffer.from("sixteen-byte-key").toString("base64");

interface RecordedGrpcCall {
  path: string;
  headers: IncomingHttpHeaders;
  messages: Array<Record<string, unknown>>;
  endedByClient: boolean;
}

type StreamHandler = (
  stream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  call: RecordedGrpcCall,
) => void;

let h2Server: Http2Server;
let h2Port: number;
let grpcCalls: RecordedGrpcCall[];
let streamHandler: StreamHandler;
let gateways: Array<{ stop(): Promise<void> }>;
let store: MemoryGatewayStore;

const geminiApp: GatewayApp = {
  name: "gem-live",
  owner: "o",
  namespace: "ns",
  provider: "gemini",
  style: "gemini",
  target: { kind: "pool" },
  state: "active",
  createdAt: "2026-11-01T00:00:00.000Z",
};

function defaultStreamHandler(
  stream: ServerHttp2Stream,
  _headers: IncomingHttpHeaders,
  call: RecordedGrpcCall,
): void {
  const splitter = new GrpcFrameSplitter();
  let responded = false;

  stream.on("data", (chunk: Buffer) => {
    for (const frame of splitter.push(new Uint8Array(chunk))) {
      const msg = decodeClientMessage(frame.payload);
      call.messages.push(msg);
      if (msg.setup && !responded) {
        responded = true;
        stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
        stream.write(encodeGrpcFrame(encodeServerMessage({ setupComplete: {} })));
      } else if (msg.realtimeInput) {
        const audioOut = Buffer.from([9, 8, 7, 6, 5, 4]).toString("base64");
        stream.write(
          encodeGrpcFrame(
            encodeServerMessage({
              serverContent: {
                inputTranscription: { text: "hello", finished: true },
                outputTranscription: { text: "hi back", finished: true },
                modelTurn: {
                  role: "model",
                  parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: audioOut } }],
                },
                turnComplete: true,
              },
            }),
          ),
        );
      }
    }
  });

  stream.on("end", () => {
    call.endedByClient = true;
    if (!stream.closed && !stream.destroyed) {
      stream.end();
    }
  });

  stream.on("wantTrailers", () => {
    stream.sendTrailers({ "grpc-status": "0" });
  });
}

beforeEach(async () => {
  resetGeminiLiveDrain();
  grpcCalls = [];
  gateways = [];
  store = new MemoryGatewayStore();
  streamHandler = defaultStreamHandler;

  h2Server = http2.createServer();
  h2Server.on("stream", (stream, headers) => {
    const call: RecordedGrpcCall = {
      path: String(headers[":path"] ?? ""),
      headers,
      messages: [],
      endedByClient: false,
    };
    grpcCalls.push(call);
    streamHandler(stream as ServerHttp2Stream, headers, call);
  });

  await new Promise<void>((resolve) => {
    h2Server.listen(0, "127.0.0.1", () => {
      h2Port = (h2Server.address() as AddressInfo).port;
      resolve();
    });
  });
});

afterEach(async () => {
  for (const g of gateways) await g.stop().catch(() => undefined);
  await new Promise<void>((resolve) => h2Server.close(() => resolve()));
});

async function boot(
  token: { value: string },
  over: {
    app?: Partial<GatewayApp>;
    members?: string[];
    creds?: GatewayHooks["creds"];
    setupTimeoutMs?: number;
  } = {},
) {
  await store.putApp({ ...geminiApp, ...over.app });
  const t = generateToken();
  token.value = t.token;
  await store.addToken({ app: geminiApp.name, prefix: t.prefix, hash: t.hash, createdAt: geminiApp.createdAt });

  const hooks: GatewayHooks = {
    host: "127.0.0.1",
    noHeartbeat: true,
    refreshBackend: new MemoryRefreshBackend(),
    migrate: async () => undefined,
    openStore: () => store,
    creds:
      over.creds ??
      ({
        get: async (_p: string, identity: string) => ({
          identity,
          accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
        }),
        refreshAfter401: async (_p: string, identity: string) => ({
          identity,
          accessToken: `tok-${identity}-refreshed-SYNTHETIC_FIXTURE`,
        }),
        markBlocked: async () => undefined,
        loggedOut: async () => false,
      } as unknown as GatewayHooks["creds"]),
    usageFor: async () => undefined,
    poolMembers: async () => over.members ?? ["m1"],
    warmBackoff: { initialMs: 10, maxMs: 20 },
    ledger: { max: 1000, flushMs: 3_600_000 },
    refreshIntervalMs: 3_600_000,
    exit: () => undefined,
    drain: { settleQuietMs: 30, settleMaxMs: 300 },
    geminiLive: {
      endpoint: `http://127.0.0.1:${h2Port}`,
      setupTimeoutMs: over.setupTimeoutMs ?? 5_000,
    },
  };

  const g = await startGateway(
    { port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, handleSignals: false },
    hooks,
  );
  gateways.push(g);
  const end = Date.now() + 3_000;
  while (!g.ready() && Date.now() < end) await Bun.sleep(10);
  return g;
}

function openWs(url: string, headers: Record<string, string>, protocols?: string[]): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, ...(protocols ? { protocols } : {}) } as never);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("ws error"));
  });
}

function nextJson(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for ws message")), 3_000);
    ws.addEventListener(
      "message",
      (e) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(e.data)) as Record<string, unknown>);
      },
      { once: true },
    );
  });
}

describe("Gemini Live WebSocket-to-gRPC (HTTP/2) bridge", () => {
  for (const path of [
    "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
    "/v1beta/live",
  ]) {
    test(`setup -> setupComplete, realtimeInput audio, serverContent audio/transcription on ${path}`, async () => {
      const token = { value: "" };
      const g = await boot(token);
      const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live${path}`, {
        "x-goog-api-key": token.value,
      });

      const setupDone = nextJson(ws);
      ws.send(
        JSON.stringify({
          setup: {
            model: "models/gemini-2.5-flash-native-audio-preview-12-2025",
            generationConfig: { responseModalities: ["AUDIO"] },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
        }),
      );
      expect(await setupDone).toEqual({ setupComplete: {} });

      const replyPromise = nextJson(ws);
      const pcmIn = Buffer.from([1, 2, 3, 4]).toString("base64");
      ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: { mimeType: "audio/pcm;rate=16000", data: pcmIn },
          },
        }),
      );
      const reply = await replyPromise;
      expect(reply).toEqual({
        serverContent: {
          inputTranscription: { text: "hello", finished: true },
          outputTranscription: { text: "hi back", finished: true },
          modelTurn: {
            role: "model",
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: Buffer.from([9, 8, 7, 6, 5, 4]).toString("base64"),
                },
              },
            ],
          },
          turnComplete: true,
        },
      });

      ws.close(1000);
      const end = Date.now() + 2_000;
      while (!grpcCalls[0]?.endedByClient && Date.now() < end) await Bun.sleep(10);

      expect(grpcCalls).toHaveLength(1);
      expect(grpcCalls[0]!.path).toBe(GEMINI_LIVE_GRPC_PATH);
      expect(grpcCalls[0]!.headers["content-type"]).toBe("application/grpc");
      expect(grpcCalls[0]!.headers.te).toBe("trailers");
      expect(grpcCalls[0]!.headers.authorization).toBe("Bearer tok-m1-SYNTHETIC_FIXTURE");
      expect(grpcCalls[0]!.headers["user-agent"]).toBe(ANTIGRAVITY_CLIENT_USER_AGENT);
      expect(JSON.stringify(grpcCalls[0]!.headers)).not.toContain(token.value);
    });
  }

  test("gateway auth accepts Authorization Bearer, Sec-WebSocket-Protocol (aisg_ and gemini-api-key.), and rejects query string", async () => {
    const token = { value: "" };
    const g = await boot(token);

    // Query string token must be rejected with 401.
    const queryRes = await fetch(`http://127.0.0.1:${g.port}/gem-live/v1beta/live?key=${token.value}`, {
      headers: {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "13",
        "sec-websocket-key": WS_KEY,
      },
    });
    expect(queryRes.status).toBe(401);

    // Authorization: Bearer
    const ws1 = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      authorization: `Bearer ${token.value}`,
    });
    ws1.close();

    // Sec-WebSocket-Protocol: gemini-api-key.<token> alongside a non-secret subprotocol
    const ws2 = await openWs(
      `ws://127.0.0.1:${g.port}/gem-live/v1beta/live`,
      {},
      ["gemini-live", `gemini-api-key.${token.value}`],
    );
    expect(ws2.protocol).toBe("gemini-live");
    ws2.close();

    // Sec-WebSocket-Protocol: bare aisg_ token
    const ws3 = await openWs(
      `ws://127.0.0.1:${g.port}/gem-live/v1beta/live`,
      {},
      ["gemini-live", token.value],
    );
    expect(ws3.protocol).toBe("gemini-live");
    ws3.close();
  });

  test("pre-setupComplete gRPC 16 UNAUTHENTICATED triggers 1 locked refresh and retries once", async () => {
    const token = { value: "" };
    let refreshes = 0;

    streamHandler = (stream, headers, call) => {
      const auth = String(headers.authorization ?? "");
      if (auth === "Bearer tok-m1-SYNTHETIC_FIXTURE") {
        // Trailers-Only gRPC 16 UNAUTHENTICATED
        stream.respond(
          { ":status": 200, "content-type": "application/grpc", "grpc-status": "16", "grpc-message": "expired" },
          { endStream: true },
        );
        return;
      }
      defaultStreamHandler(stream, headers, call);
    };

    const g = await boot(token, {
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }),
        refreshAfter401: async (_p: string, identity: string, rejected: string) => {
          refreshes += 1;
          expect(rejected).toBe("tok-m1-SYNTHETIC_FIXTURE");
          return { identity, accessToken: `tok-${identity}-refreshed-SYNTHETIC_FIXTURE` };
        },
        loggedOut: async () => false,
      } as unknown as GatewayHooks["creds"],
    });

    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(ws);
    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
    expect(await setupDone).toEqual({ setupComplete: {} });
    expect(refreshes).toBe(1);
    expect(grpcCalls).toHaveLength(2);
    expect(grpcCalls[0]!.headers.authorization).toBe("Bearer tok-m1-SYNTHETIC_FIXTURE");
    expect(grpcCalls[1]!.headers.authorization).toBe("Bearer tok-m1-refreshed-SYNTHETIC_FIXTURE");
    ws.close();
  });

  test("pre-setupComplete gRPC 7 PERMISSION_DENIED fails over to next pool member without suspending for cloudcode-pa", async () => {
    const token = { value: "" };
    let blockedCalls = 0;

    streamHandler = (stream, headers, call) => {
      const auth = String(headers.authorization ?? "");
      if (auth === "Bearer tok-m1-SYNTHETIC_FIXTURE") {
        stream.respond(
          { ":status": 200, "content-type": "application/grpc", "grpc-status": "7", "grpc-message": "missing aicode scope" },
          { endStream: true },
        );
        return;
      }
      defaultStreamHandler(stream, headers, call);
    };

    const g = await boot(token, {
      members: ["m1", "m2"],
      creds: {
        get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE` }),
        refreshAfter401: async () => {
          throw new Error("should not refresh on 7");
        },
        markBlocked: async () => {
          blockedCalls += 1;
        },
        loggedOut: async () => false,
      } as unknown as GatewayHooks["creds"],
    });

    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(ws);
    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
    expect(await setupDone).toEqual({ setupComplete: {} });
    expect(blockedCalls).toBe(0);
    expect(grpcCalls).toHaveLength(2);
    expect(grpcCalls[0]!.headers.authorization).toBe("Bearer tok-m1-SYNTHETIC_FIXTURE");
    expect(grpcCalls[1]!.headers.authorization).toBe("Bearer tok-m2-SYNTHETIC_FIXTURE");
    ws.close();
  });

  test("pre-setupComplete gRPC 8 RESOURCE_EXHAUSTED records live hold and fails over to next pool member", async () => {
    const token = { value: "" };

    streamHandler = (stream, headers, call) => {
      const auth = String(headers.authorization ?? "");
      if (auth === "Bearer tok-m1-SYNTHETIC_FIXTURE") {
        stream.respond(
          { ":status": 200, "content-type": "application/grpc", "grpc-status": "8", "grpc-message": "quota exhausted" },
          { endStream: true },
        );
        return;
      }
      defaultStreamHandler(stream, headers, call);
    };

    const g = await boot(token, { members: ["m1", "m2"] });
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(ws);
    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
    expect(await setupDone).toEqual({ setupComplete: {} });
    expect(isGeminiLiveHeld("m1", Date.now())).toBe(true);
    expect(grpcCalls).toHaveLength(2);
    expect(grpcCalls[1]!.headers.authorization).toBe("Bearer tok-m2-SYNTHETIC_FIXTURE");
    ws.close();
  });

  test("drain: stop() closes open Gemini Live WebSocket with 1012 and ends HTTP/2 stream cleanly", async () => {
    const token = { value: "" };
    const g = await boot(token);
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(ws);
    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
    expect(await setupDone).toEqual({ setupComplete: {} });

    const closeCode = new Promise<number>((resolve) => {
      ws.onclose = (e) => resolve(e.code);
    });
    const t0 = Date.now();
    await g.stop();
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(await closeCode).toBe(1012);
    const end = Date.now() + 2_000;
    while (!grpcCalls[0]?.endedByClient && Date.now() < end) await Bun.sleep(10);
    expect(grpcCalls[0]!.endedByClient).toBe(true);
  });
});
