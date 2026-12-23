import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import http2, { type Http2Server, type IncomingHttpHeaders, type ServerHttp2Stream } from "node:http2";
import net, { type AddressInfo } from "node:net";
import {
  decodeClientMessage,
  decodeStreamVoiceRequest,
  encodeGrpcFrame,
  encodeServerMessage,
  encodeStreamVoiceResponse,
  GrpcFrameSplitter,
  ProtoWriter,
  STREAM_VOICE_BACKEND_LOCAL,
  STREAM_VOICE_STATE,
} from "../../src/gateway/gemini-live-proto.ts";
import {
  classifyPermissionDenied,
  decodeGrpcMessage,
  extractSetupVoice,
  GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL,
  GEMINI_LIVE_GRPC_PATH,
  GEMINI_LIVE_GRPC_PATH_V1MAIN,
  GEMINI_LIVE_MAX_DIAGNOSTIC_CHARS,
  GEMINI_LIVE_NATIVE_VOICE_MODEL,
  GEMINI_LIVE_STREAM_VOICE_GRPC_PATH,
  GEMINI_LIVE_STREAM_VOICE_USER_AGENT,
  GEMINI_LIVE_STREAM_VOICE_VERSION,
  GEMINI_STREAM_VOICE_DEFAULT,
  isGeminiLiveHeld,
  isGeminiLiveInvalidModelError,
  isGeminiLiveTextOnlyModelError,
  isStreamVoiceModel,
  normalizeGeminiLiveModel,
  redactGrpcMessage,
  resetGeminiLiveDrain,
  resolveGeminiStreamVoice,
} from "../../src/gateway/gemini-live-bridge.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";
import { startGateway, type GatewayHooks } from "../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp, UsageRow } from "../../src/gateway/types.ts";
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
  namespace: "agents", consumer: "agents",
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
    streamVoiceReadyGraceMs?: number;
    streamVoiceTurnIdleMs?: number;
    streamVoiceEmptyTurnMs?: number;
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
      ...(over.streamVoiceReadyGraceMs !== undefined ? { streamVoiceReadyGraceMs: over.streamVoiceReadyGraceMs } : {}),
      ...(over.streamVoiceTurnIdleMs !== undefined ? { streamVoiceTurnIdleMs: over.streamVoiceTurnIdleMs } : {}),
      ...(over.streamVoiceEmptyTurnMs !== undefined ? { streamVoiceEmptyTurnMs: over.streamVoiceEmptyTurnMs } : {}),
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
  const merged = Object.keys(headers).some((k) => k.toLowerCase() === "user-agent")
    ? headers
    : { "user-agent": "antigravity/cli/1.5.20 (SYNTHETIC)", ...headers };
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: merged, ...(protocols ? { protocols } : {}) } as never);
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

  test("raw HTTP upgrade with ONLY credential Sec-WebSocket-Protocol never echoes token in 101 response", async () => {
    const token = { value: "" };
    const g = await boot(token);

    const rawUpgrade = (protoHeader: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const socket = net.connect(g.port, "127.0.0.1", () => {
          socket.write(
            [
              "GET /gem-live/v1beta/live HTTP/1.1",
              `Host: 127.0.0.1:${g.port}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              "Sec-WebSocket-Version: 13",
              `Sec-WebSocket-Key: ${WS_KEY}`,
              "User-Agent: antigravity/cli/1.5.20 (SYNTHETIC)",
              `Sec-WebSocket-Protocol: ${protoHeader}`,
              "",
              "",
            ].join("\r\n"),
          );
        });
        let head = "";
        const timer = setTimeout(() => {
          socket.destroy();
          reject(new Error("raw upgrade timed out"));
        }, 3_000);
        socket.on("data", (chunk) => {
          head += chunk.toString("utf8");
          const end = head.indexOf("\r\n\r\n");
          if (end >= 0) {
            clearTimeout(timer);
            socket.destroy();
            resolve(head.slice(0, end));
          }
        });
        socket.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

    for (const offered of [`gemini-api-key.${token.value}`, token.value]) {
      const responseHead = await rawUpgrade(offered);
      expect(responseHead).toContain("101");
      expect(responseHead).not.toContain(token.value);
      expect(responseHead.toLowerCase()).not.toContain("aisg_");
      expect(responseHead.toLowerCase()).not.toContain("gemini-api-key.");
    }
  });

  test("app.models allowlist enforces setup.model (normalising models/ prefix), rejects disallowed or missing with 1008", async () => {
    const token = { value: "" };
    const g = await boot(token, {
      app: { models: ["gemini-2.5-flash-native-audio-preview-12-2025"] },
    });

    // Disallowed model -> 1008, no upstream gRPC call
    const wsBad = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const badClose = new Promise<number>((resolve) => {
      wsBad.onclose = (e) => resolve(e.code);
    });
    wsBad.send(JSON.stringify({ setup: { model: "models/gemini-disallowed" } }));
    expect(await badClose).toBe(1008);
    expect(grpcCalls).toHaveLength(0);

    // Missing model -> 1008, no upstream gRPC call
    const wsMissing = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const missingClose = new Promise<number>((resolve) => {
      wsMissing.onclose = (e) => resolve(e.code);
    });
    wsMissing.send(JSON.stringify({ setup: {} }));
    expect(await missingClose).toBe(1008);
    expect(grpcCalls).toHaveLength(0);

    // Allowed model with models/ prefix -> succeeds
    const wsOk = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(wsOk);
    wsOk.send(JSON.stringify({ setup: { model: "models/gemini-2.5-flash-native-audio-preview-12-2025" } }));
    expect(await setupDone).toEqual({ setupComplete: {} });
    expect(grpcCalls).toHaveLength(1);
    wsOk.close();
  });

  test("setupComplete is always delivered before subsequent frames in the same HTTP/2 DATA chunk", async () => {
    const token = { value: "" };
    streamHandler = (stream) => {
      const splitter = new GrpcFrameSplitter();
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const msg = decodeClientMessage(frame.payload);
          if (msg.setup) {
            stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
            const f1 = encodeGrpcFrame(encodeServerMessage({ setupComplete: {} }));
            const f2 = encodeGrpcFrame(
              encodeServerMessage({
                serverContent: {
                  modelTurn: { role: "model", parts: [{ text: "first greeting" }] },
                  turnComplete: true,
                },
              }),
            );
            // Send both frames in a single HTTP/2 DATA chunk.
            stream.write(Buffer.concat([f1, f2]));
          }
        }
      });
      stream.on("end", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const g = await boot(token);
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const received: Array<Record<string, unknown>> = [];
    const twoReceived = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for two frames")), 3_000);
      ws.addEventListener("message", (e) => {
        received.push(JSON.parse(String(e.data)) as Record<string, unknown>);
        if (received.length === 2) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
    await twoReceived;
    expect(received[0]).toEqual({ setupComplete: {} });
    expect(received[1]).toEqual({
      serverContent: {
        modelTurn: { role: "model", parts: [{ text: "first greeting" }] },
        turnComplete: true,
      },
    });
    ws.close();
  });

  test("pending client frame buffer cap closes session with 1009 when exceeded while connecting", async () => {
    const token = { value: "" };
    // Never respond with setupComplete so session stays in `connecting`.
    streamHandler = (stream) => {
      stream.on("data", () => undefined);
    };

    const g = await boot(token);
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const closeCode = new Promise<number>((resolve) => {
      ws.onclose = (e) => resolve(e.code);
    });
    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
    for (let i = 0; i < 35; i++) {
      ws.send(JSON.stringify({ realtimeInput: { text: `msg-${i}` } }));
    }
    expect(await closeCode).toBe(1009);
  });

  test("omits x-goog-user-project on primary attempt and logs redacted grpcDetail + errorCategory on percent-encoded PERMISSION_DENIED", async () => {
    const token = { value: "" };
    const logs: string[] = [];
    const infoSpy = spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(" "));
    });

    try {
      streamHandler = (stream, headers, call) => {
        const auth = String(headers.authorization ?? "");
        if (auth === "Bearer tok-m1-SYNTHETIC_FIXTURE") {
          stream.respond(
            {
              ":status": 200,
              "content-type": "application/grpc",
              "grpc-status": "7",
              "grpc-message": encodeURIComponent(
                "Caller project secret-proj-123 lacks oauth scope for user@example.test",
              ),
            },
            { endStream: true },
          );
          return;
        }
        defaultStreamHandler(stream, headers, call);
      };

      const g = await boot(token, {
        members: ["m1", "m2"],
        creds: {
          get: async (_p: string, identity: string) => ({
            identity,
            accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
            projectId: `proj-${identity}`,
          }),
          refreshAfter401: async () => {
            throw new Error("should not refresh on 7");
          },
          markBlocked: async () => undefined,
          loggedOut: async () => false,
        } as unknown as GatewayHooks["creds"],
      });

      const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
        "x-goog-api-key": token.value,
      });
      const setupDone = nextJson(ws);
      ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
      expect(await setupDone).toEqual({ setupComplete: {} });

      // Primary attempts must omit x-goog-user-project (managed companion projects reject it).
      expect(grpcCalls).toHaveLength(2);
      expect(grpcCalls[0]!.path).toBe(GEMINI_LIVE_GRPC_PATH);
      expect(grpcCalls[0]!.headers["x-goog-user-project"]).toBeUndefined();
      expect(grpcCalls[1]!.path).toBe(GEMINI_LIVE_GRPC_PATH);
      expect(grpcCalls[1]!.headers["x-goog-user-project"]).toBeUndefined();

      const deniedLog = logs
        .map((l) => {
          try {
            return JSON.parse(l) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.event === "gemini_live_permission_denied");
      expect(deniedLog).toBeDefined();
      expect(deniedLog?.grpcStatus).toBe(7);
      expect(deniedLog?.errorCategory).toBe("scope");
      expect(deniedLog?.grpcPath).toBe(GEMINI_LIVE_GRPC_PATH);
      expect(deniedLog?.sentUserProject).toBe(false);
      expect(typeof deniedLog?.grpcDetail).toBe("string");
      expect(String(deniedLog?.grpcDetail)).toContain("lacks oauth scope");

      // Must never leak raw project IDs, email addresses, or tokens.
      const allLogs = logs.join("\n");
      expect(allLogs).not.toContain("secret-proj-123");
      expect(allLogs).not.toContain("proj-m1");
      expect(allLogs).not.toContain("user@example.test");
      expect(allLogs).not.toContain("SYNTHETIC_FIXTURE");

      ws.close();
    } finally {
      infoSpy.mockRestore();
    }
  });

  test("falls back from v1alpha to v1main on non-scope PERMISSION_DENIED without burning the member", async () => {
    const token = { value: "" };

    streamHandler = (stream, headers, call) => {
      if (headers[":path"] === GEMINI_LIVE_GRPC_PATH) {
        stream.respond(
          {
            ":status": 200,
            "content-type": "application/grpc",
            "grpc-status": "7",
            "grpc-message": encodeURIComponent("v1alpha endpoint not enabled for caller"),
          },
          { endStream: true },
        );
        return;
      }
      defaultStreamHandler(stream, headers, call);
    };

    const g = await boot(token, {
      members: ["m1", "m2"],
      creds: {
        get: async (_p: string, identity: string) => ({
          identity,
          accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
          projectId: `proj-${identity}`,
        }),
        refreshAfter401: async () => {
          throw new Error("should not refresh on 7");
        },
        markBlocked: async () => undefined,
        loggedOut: async () => false,
      } as unknown as GatewayHooks["creds"],
    });

    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(ws);
    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
    expect(await setupDone).toEqual({ setupComplete: {} });

    expect(grpcCalls).toHaveLength(2);
    expect(grpcCalls[0]!.path).toBe(GEMINI_LIVE_GRPC_PATH);
    expect(grpcCalls[0]!.headers["x-goog-user-project"]).toBeUndefined();
    expect(grpcCalls[0]!.headers.authorization).toBe("Bearer tok-m1-SYNTHETIC_FIXTURE");
    expect(grpcCalls[1]!.path).toBe(GEMINI_LIVE_GRPC_PATH_V1MAIN);
    expect(grpcCalls[1]!.headers["x-goog-user-project"]).toBeUndefined();
    expect(grpcCalls[1]!.headers.authorization).toBe("Bearer tok-m1-SYNTHETIC_FIXTURE");
    ws.close();
  });

  test("falls back to x-goog-user-project on project PERMISSION_DENIED when cred.projectId is set", async () => {
    const token = { value: "" };

    streamHandler = (stream, headers, call) => {
      if (!headers["x-goog-user-project"]) {
        stream.respond(
          {
            ":status": 200,
            "content-type": "application/grpc",
            "grpc-status": "7",
            "grpc-message": encodeURIComponent("Your application is authenticating by using local Application Default Credentials. Quota project is required."),
          },
          { endStream: true },
        );
        return;
      }
      defaultStreamHandler(stream, headers, call);
    };

    const g = await boot(token, {
      members: ["m1"],
      creds: {
        get: async (_p: string, identity: string) => ({
          identity,
          accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
          projectId: `proj-${identity}`,
        }),
        refreshAfter401: async () => {
          throw new Error("should not refresh on 7");
        },
        markBlocked: async () => undefined,
        loggedOut: async () => false,
      } as unknown as GatewayHooks["creds"],
    });

    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(ws);
    ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));
    expect(await setupDone).toEqual({ setupComplete: {} });

    expect(grpcCalls).toHaveLength(2);
    expect(grpcCalls[0]!.path).toBe(GEMINI_LIVE_GRPC_PATH);
    expect(grpcCalls[0]!.headers["x-goog-user-project"]).toBeUndefined();
    expect(grpcCalls[1]!.path).toBe(GEMINI_LIVE_GRPC_PATH);
    expect(grpcCalls[1]!.headers["x-goog-user-project"]).toBe("proj-m1");
    ws.close();
  });

  test("surfaces redacted diagnostic in error frame and WS close reason when all PERMISSION_DENIED attempts fail", async () => {
    const token = { value: "" };
    const logs: string[] = [];
    const infoSpy = spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(" "));
    });

    try {
      streamHandler = (stream, headers) => {
        const msg = headers["x-goog-user-project"]
          ? "Caller does not have required permission to use project proj-m1"
          : "Access denied for account user@example.test on project companion-proj-99 with trace deadbeef01234567";
        stream.respond(
          {
            ":status": 200,
            "content-type": "application/grpc",
            "grpc-status": "7",
            "grpc-message": encodeURIComponent(msg),
          },
          { endStream: true },
        );
      };

      const g = await boot(token, {
        app: { target: { kind: "pin", identity: "m1" } },
        members: ["m1"],
        creds: {
          get: async (_p: string, identity: string) => ({
            identity,
            accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`,
            projectId: `proj-${identity}`,
          }),
          refreshAfter401: async () => {
            throw new Error("should not refresh on 7");
          },
          markBlocked: async () => undefined,
          loggedOut: async () => false,
        } as unknown as GatewayHooks["creds"],
      });

      const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
        "x-goog-api-key": token.value,
      });
      const errorFramePromise = nextJson(ws);
      const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.onclose = (e) => resolve({ code: e.code, reason: e.reason });
      });

      ws.send(JSON.stringify({ setup: { model: "models/gemini-live-test" } }));

      const errorFrame = await errorFramePromise;
      const closed = await closePromise;

      expect(closed.code).toBe(1008);
      expect(Buffer.byteLength(closed.reason, "utf8")).toBeLessThanOrEqual(123);
      expect(closed.reason).toContain("permission_denied (project):");
      expect(closed.reason).not.toContain("user@example.test");
      expect(closed.reason).not.toContain("companion-proj-99");
      expect(closed.reason).not.toContain("deadbeef01234567");

      expect(errorFrame).toMatchObject({
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          category: "project",
        },
      });
      const errMsg = String((errorFrame.error as Record<string, unknown>).message ?? "");
      expect(errMsg).toContain("<email>");
      expect(errMsg).toContain("<project>");
      expect(errMsg).toContain("<id>");
      expect(errMsg).not.toContain("user@example.test");
      expect(errMsg).not.toContain("companion-proj-99");
      expect(errMsg).not.toContain("deadbeef01234567");
      // Primary v1alpha diagnostic must be preserved rather than masked by fallback x-goog-user-project error.
      expect(errMsg).toContain("Access denied");

      const summaryLog = logs
        .map((l) => {
          try {
            return JSON.parse(l) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.event === "gemini_live");
      expect(summaryLog?.grpcDetail).toBe(errMsg);
    } finally {
      infoSpy.mockRestore();
    }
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

  test("bare setup.model is prefixed with models/ before reaching upstream gRPC", async () => {
    const token = { value: "" };
    const g = await boot(token);
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(ws);
    ws.send(JSON.stringify({ setup: { model: "proactive-observer-v10" } }));
    expect(await setupDone).toEqual({ setupComplete: {} });
    expect(grpcCalls).toHaveLength(1);
    const sentSetup = grpcCalls[0]!.messages[0]!.setup as Record<string, unknown>;
    expect(sentSetup.model).toBe("models/proactive-observer-v10");
    ws.close();
  });

  test("pre-setupComplete gRPC 3 invalid model and text-only output fall back cleanly on the same member", async () => {
    const token = { value: "" };
    streamHandler = (stream, headers, call) => {
      const splitter = new GrpcFrameSplitter();
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const msg = decodeClientMessage(frame.payload);
          call.messages.push(msg);
          const setup = msg.setup as
            | { model?: string; generationConfig?: { responseModalities?: string[] } }
            | undefined;
          if (!setup) continue;
          if (setup.model !== GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL) {
            stream.respond(
              {
                ":status": 200,
                "content-type": "application/grpc",
                "grpc-status": "3",
                "grpc-message": encodeURIComponent("Field BidiGenerateContentSetup.model has an invalid value. invalid model"),
              },
              { endStream: true },
            );
            return;
          }
          const modalities = setup.generationConfig?.responseModalities ?? [];
          if (modalities.includes("AUDIO")) {
            stream.respond(
              {
                ":status": 200,
                "content-type": "application/grpc",
                "grpc-status": "3",
                "grpc-message": encodeURIComponent("This model only supports text output."),
              },
              { endStream: true },
            );
            return;
          }
          stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
          stream.write(encodeGrpcFrame(encodeServerMessage({ setupComplete: {} })));
        }
      });
      stream.on("end", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const g = await boot(token);
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const setupDone = nextJson(ws);
    ws.send(
      JSON.stringify({
        setup: {
          model: "models/gemini-4-hydrogen",
          generationConfig: { responseModalities: ["AUDIO"] },
        },
      }),
    );
    expect(await setupDone).toEqual({ setupComplete: {} });
    expect(grpcCalls).toHaveLength(3);
    expect((grpcCalls[0]!.messages[0]!.setup as Record<string, unknown>).model).toBe("models/gemini-4-hydrogen");
    expect((grpcCalls[1]!.messages[0]!.setup as Record<string, unknown>).model).toBe(GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL);
    const thirdSetup = grpcCalls[2]!.messages[0]!.setup as {
      model?: string;
      generationConfig?: { responseModalities?: string[] };
    };
    expect(thirdSetup.model).toBe(GEMINI_LIVE_DEFAULT_UPSTREAM_MODEL);
    expect(thirdSetup.generationConfig?.responseModalities).toEqual(["TEXT"]);
    ws.close();
  });

  test("gRPC 3 invalid model does NOT fall back to default upstream model when app.models excludes it", async () => {
    const token = { value: "" };
    streamHandler = (stream, _headers, call) => {
      const splitter = new GrpcFrameSplitter();
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          call.messages.push(decodeClientMessage(frame.payload));
          stream.respond(
            {
              ":status": 200,
              "content-type": "application/grpc",
              "grpc-status": "3",
              "grpc-message": encodeURIComponent("Field BidiGenerateContentSetup.model has an invalid value. invalid model"),
            },
            { endStream: true },
          );
        }
      });
    };

    const g = await boot(token, { app: { models: ["gemini-4-hydrogen"] } });
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.onclose = (e) => resolve({ code: e.code, reason: e.reason });
    });
    ws.send(JSON.stringify({ setup: { model: "models/gemini-4-hydrogen" } }));
    const closeInfo = await closed;
    expect(closeInfo.code).toBe(1011);
    expect(closeInfo.reason).toContain("invalid model");
    expect(grpcCalls).toHaveLength(1);
  });

  test("models/antigravity-voice routes directly to StreamVoice and bridges native PCM audio, transcripts, barge-in, and language_server_call", async () => {
    expect(isStreamVoiceModel(GEMINI_LIVE_NATIVE_VOICE_MODEL)).toBe(true);
    expect(isStreamVoiceModel("antigravity-voice")).toBe(true);
    expect(isStreamVoiceModel("models/proactive-observer-v10")).toBe(false);

    const token = { value: "" };
    const svRequests: Array<ReturnType<typeof decodeStreamVoiceRequest>> = [];
    streamHandler = (stream, _headers, _call) => {
      const splitter = new GrpcFrameSplitter();
      let sentListening = false;
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const req = decodeStreamVoiceRequest(frame.payload);
          svRequests.push(req);
          if (req.setup && !sentListening) {
            sentListening = true;
            stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
            stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.STARTING } })));
            stream.write(
              encodeGrpcFrame(
                encodeStreamVoiceResponse({
                  languageServerCall: { callId: 99, method: 1 },
                }),
              ),
            );
            stream.write(
              encodeGrpcFrame(
                encodeStreamVoiceResponse({
                  languageServerCall: { callId: 100, method: 5 },
                }),
              ),
            );
            stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.LISTENING } })));
          } else if (req.micAudio || req.userTranscript) {
            stream.write(
              encodeGrpcFrame(
                encodeStreamVoiceResponse({
                  userSpeech: { text: "say hello", seq: 1, interim: false },
                }),
              ),
            );
            stream.write(
              encodeGrpcFrame(
                encodeStreamVoiceResponse({
                  voiceAudio: new Uint8Array([10, 20, 30, 40]),
                }),
              ),
            );
            stream.write(
              encodeGrpcFrame(
                encodeStreamVoiceResponse({
                  voiceTranscript: { text: "Hello there!", seq: 1, audioMs: 180 },
                }),
              ),
            );
            stream.write(
              encodeGrpcFrame(
                encodeStreamVoiceResponse({
                  audioTiming: { seq: 1, audioMs: 180, playbackSpeed: 1.0 },
                }),
              ),
            );
          }
        }
      });
      stream.on("end", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const g = await boot(token, { streamVoiceTurnIdleMs: 30 });
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const received: Array<Record<string, unknown>> = [];
    const waitCount = (n: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (received.length >= n) resolve();
        };
        ws.addEventListener("message", (ev) => {
          received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
          check();
        });
        check();
      });

    const gotAll = waitCount(5);
    ws.send(
      JSON.stringify({
        setup: {
          model: GEMINI_LIVE_NATIVE_VOICE_MODEL,
          agentName: "Gemini Live",
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Zephyr" } } },
          },
          systemInstruction: { parts: [{ text: "Be helpful." }] },
        },
      }),
    );

    // Wait briefly for setupComplete before sending audio
    await new Promise<void>((resolve) => {
      const check = () => {
        if (received.some((m) => m.setupComplete !== undefined)) resolve();
        else setTimeout(check, 10);
      };
      check();
    });

    ws.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: Buffer.from([1, 2, 3, 4]).toString("base64") }],
        },
      }),
    );
    await gotAll;

    expect(grpcCalls).toHaveLength(1);
    expect(grpcCalls[0]!.path).toBe("/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/StreamVoice");
    expect(grpcCalls[0]!.path).toBe(GEMINI_LIVE_STREAM_VOICE_GRPC_PATH);
    expect(grpcCalls[0]!.headers["user-agent"]).toBe(GEMINI_LIVE_STREAM_VOICE_USER_AGENT);
    expect(grpcCalls[0]!.headers["user-agent"]).toBe(
      "antigravity/hub/2.39.0 (aidev_client; os_type=linux; arch=amd64; cl=1031873201; auth_method=consumer) grpc-go/1.87.0-dev",
    );
    expect(grpcCalls[0]!.headers["x-aicode-account-track"]).toBe("consumer");
    expect(svRequests[0]!.setup?.voice).toBe("Zephyr");
    expect(svRequests[0]!.setup?.sampleRateHertz).toBe(16_000);
    expect(svRequests[0]!.setup?.sendsUserTranscript).toBe(true);
    expect(svRequests[0]!.setup?.clientVersion).toBe(GEMINI_LIVE_STREAM_VOICE_VERSION);
    expect(svRequests[0]!.setup?.clientVersion).toBe("2.39.0");
    expect(svRequests[0]!.setup?.languageServerVersion).toBe("2.39.0");
    expect(svRequests[0]!.setup?.backend).toBe(STREAM_VOICE_BACKEND_LOCAL);
    expect(svRequests[0]!.setup?.runtimeEnvironment).toEqual({
      host: "antigravity_app",
      binary: "antigravity",
      os: "linux",
    });
    expect(svRequests[0]!.setup?.agentName).toBe("Gemini Live");
    expect(svRequests[0]!.setup?.personaInstructions).toBe("Be helpful.");
    expect(svRequests[0]!.setup?.hostedOnProxy).toBeUndefined();
    // STREAM_AGENT_STATE_UPDATES (method 1) stays open after sending an empty response (no end).
    const streamReplies = svRequests.filter((r) => r.languageServerReply?.callId === 99);
    expect(streamReplies).toHaveLength(1);
    expect(streamReplies[0]!.languageServerReply?.response).toEqual(new Uint8Array(0));
    expect(streamReplies[0]!.languageServerReply?.hasEnd).toBeUndefined();
    // Unary GET_CASCADE_MODEL_CONFIG_DATA (method 5) sends response then OK end.
    const unaryReplies = svRequests.filter((r) => r.languageServerReply?.callId === 100);
    expect(unaryReplies).toHaveLength(2);
    expect(unaryReplies[0]!.languageServerReply?.response).toEqual(new Uint8Array(0));
    expect(unaryReplies[1]!.languageServerReply?.hasEnd).toBe(true);
    expect(svRequests.some((r) => r.micAudio && r.micAudio.byteLength === 4 && r.micSeq === 1)).toBe(true);

    expect(received[0]).toEqual({ setupComplete: {} });
    expect(received[1]).toEqual({
      serverContent: { inputTranscription: { text: "say hello", finished: true } },
    });
    expect(received[2]).toEqual({
      serverContent: {
        modelTurn: {
          role: "model",
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from([10, 20, 30, 40]).toString("base64") } }],
        },
      },
    });
    expect(received[3]).toEqual({
      serverContent: { outputTranscription: { text: "Hello there!" } },
    });
    expect(received[4]).toEqual({
      serverContent: { turnComplete: true },
    });
    ws.close();
  });

  test("StreamVoice emits setupComplete after HTTP/2 200 headers when upstream stays open without sending LISTENING", async () => {
    const token = { value: "" };
    const svRequests: Array<ReturnType<typeof decodeStreamVoiceRequest>> = [];
    streamHandler = (stream, _headers, _call) => {
      const splitter = new GrpcFrameSplitter();
      let responded = false;
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const req = decodeStreamVoiceRequest(frame.payload);
          svRequests.push(req);
          if (req.setup && !responded) {
            responded = true;
            // Upstream returns HTTP/2 200 headers and waits for client audio/text without sending LISTENING.
            stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
          } else if (req.micAudio) {
            stream.write(
              encodeGrpcFrame(
                encodeStreamVoiceResponse({
                  voiceAudio: new Uint8Array([5, 6, 7, 8]),
                }),
              ),
            );
            stream.write(
              encodeGrpcFrame(
                encodeStreamVoiceResponse({
                  audioTiming: { seq: 1, audioMs: 120, playbackSpeed: 1.0 },
                }),
              ),
            );
          }
        }
      });
      stream.on("end", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const g = await boot(token, {
      setupTimeoutMs: 5_000,
      streamVoiceReadyGraceMs: 40,
      streamVoiceTurnIdleMs: 30,
    });
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const received: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    ws.send(
      JSON.stringify({
        setup: {
          model: GEMINI_LIVE_NATIVE_VOICE_MODEL,
          generationConfig: { responseModalities: ["AUDIO"] },
        },
      }),
    );

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for setupComplete")), 2_000);
      const check = () => {
        if (received.some((m) => m.setupComplete !== undefined)) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });

    ws.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: Buffer.from([1, 2, 3, 4]).toString("base64") }],
        },
      }),
    );

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for audio reply")), 2_000);
      const check = () => {
        if (received.length >= 3) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });

    expect(grpcCalls).toHaveLength(1);
    expect(grpcCalls[0]!.headers["x-aicode-account-track"]).toBe("consumer");
    expect(svRequests.some((r) => r.micAudio && r.micAudio.byteLength === 4)).toBe(true);
    expect(received[0]).toEqual({ setupComplete: {} });
    expect(received[2]).toEqual({ serverContent: { turnComplete: true } });
    ws.close();
  });

  test("StreamVoice classifies LOCATION_NOT_ELIGIBLE and 'Voice mode is not available here yet' as category location", async () => {
    expect(classifyPermissionDenied("Voice mode is not available here yet")).toBe("location");
    expect(classifyPermissionDenied("denied", ["LOCATION_NOT_ELIGIBLE"])).toBe("location");
    expect(classifyPermissionDenied("denied", ["ACCESS_TOKEN_SCOPE_INSUFFICIENT"])).toBe("scope");

    const errorInfo = new ProtoWriter();
    errorInfo.writeString(1, "LOCATION_NOT_ELIGIBLE");
    const anyMsg = new ProtoWriter();
    anyMsg.writeString(1, "type.googleapis.com/google.rpc.ErrorInfo");
    anyMsg.writeBytes(2, errorInfo.finish());
    const statusMsg = new ProtoWriter();
    statusMsg.writeVarint(1, 7);
    statusMsg.writeString(2, "Voice mode is not available here yet");
    statusMsg.writeMessage(3, anyMsg.finish());
    const detailsBin = Buffer.from(statusMsg.finish()).toString("base64");

    const token = { value: "" };
    streamHandler = (stream) => {
      stream.respond(
        {
          ":status": 200,
          "content-type": "application/grpc",
          "grpc-status": "7",
          "grpc-message": encodeURIComponent("Voice mode is not available here yet"),
          "grpc-status-details-bin": detailsBin,
        },
        { endStream: true },
      );
    };

    const logs: string[] = [];
    const logSpy = spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(" "));
    });
    try {
      const g = await boot(token, {
        app: { target: { kind: "pin", identity: "alpha" } },
        creds: {
          get: async (_p: string, identity: string) => ({
            identity,
            accessToken: "tok-alpha-SYNTHETIC_FIXTURE",
            projectId: "proj-SYNTHETIC_FIXTURE",
          }),
          refreshAfter401: async (_p: string, identity: string) => ({
            identity,
            accessToken: "tok-alpha-refreshed-SYNTHETIC_FIXTURE",
          }),
          markBlocked: async () => undefined,
          loggedOut: async () => false,
        } as unknown as GatewayHooks["creds"],
      });

      const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
        "x-goog-api-key": token.value,
      });
      const frames: Array<Record<string, unknown>> = [];
      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.addEventListener("message", (ev) => {
          frames.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
        });
        ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
      });

      ws.send(JSON.stringify({ setup: { model: GEMINI_LIVE_NATIVE_VOICE_MODEL } }));
      const closeEvent = await closed;

      // Location refusal must not burn a second retry with x-goog-user-project.
      expect(grpcCalls).toHaveLength(1);
      expect(grpcCalls[0]!.headers["x-aicode-account-track"]).toBe("consumer");
      expect(closeEvent.code).toBe(1008);
      expect(closeEvent.reason).toContain("permission_denied (location)");
      expect(frames).toEqual([
        {
          error: {
            code: 403,
            status: "PERMISSION_DENIED",
            category: "location",
            message: "Voice mode is not available here yet",
          },
        },
      ]);
      const permLog = logs
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .find((entry) => entry?.event === "gemini_live_permission_denied");
      expect(permLog?.errorCategory).toBe("location");
    } finally {
      logSpy.mockRestore();
    }
  });

  test("StreamVoice logs non-secret h2Status, receivedFrameTypes, and lsCallMethods on pre-setup failure", async () => {
    const token = { value: "" };
    streamHandler = (stream) => {
      const splitter = new GrpcFrameSplitter();
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const req = decodeStreamVoiceRequest(frame.payload);
          if (!req.setup) continue;
          stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
          stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.STARTING } })));
          stream.write(
            encodeGrpcFrame(
              encodeStreamVoiceResponse({
                languageServerCall: { callId: 7, method: 5 },
              }),
            ),
          );
          stream.write(
            encodeGrpcFrame(
              encodeStreamVoiceResponse({
                status: { state: STREAM_VOICE_STATE.FAILED, failureReason: 7, message: "Something went wrong" },
              }),
            ),
          );
          stream.end();
        }
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const logs: string[] = [];
    const logSpy = spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(" "));
    });
    try {
      const g = await boot(token, { app: { target: { kind: "pin", identity: "alpha" } } });
      const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
        "x-goog-api-key": token.value,
      });
      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
      });
      ws.send(JSON.stringify({ setup: { model: GEMINI_LIVE_NATIVE_VOICE_MODEL } }));
      const closeEvent = await closed;

      expect(closeEvent.code).toBe(1013);
      expect(closeEvent.reason).toContain("Something went wrong");

      const summaryLog = logs
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .find((entry) => entry?.event === "gemini_live");
      expect(summaryLog?.grpcStatus).toBe(14);
      expect(summaryLog?.grpcDetail).toBe("Something went wrong");
      expect(summaryLog?.h2Status).toBe(200);
      expect(summaryLog?.receivedFrameTypes).toEqual([
        "status:STARTING",
        "ls_call:GET_CASCADE_MODEL_CONFIG_DATA",
        "status:FAILED:OTHER",
      ]);
      expect(summaryLog?.lsCallMethods).toEqual(["GET_CASCADE_MODEL_CONFIG_DATA"]);
    } finally {
      logSpy.mockRestore();
    }
  });

  test("StreamVoice does not fire turnComplete on per-chunk audio_timing, deduplicates user_speech, and cancels turnComplete on clear_audio", async () => {
    const token = { value: "" };
    streamHandler = (stream) => {
      const splitter = new GrpcFrameSplitter();
      let sentListening = false;
      let turnIndex = 0;
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const req = decodeStreamVoiceRequest(frame.payload);
          if (req.setup && !sentListening) {
            sentListening = true;
            stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
            stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.LISTENING } })));
          } else if (req.micAudio) {
            turnIndex += 1;
            if (turnIndex === 1) {
              // Interim + final + duplicate final user_speech: only one final inputTranscription should be emitted.
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ userSpeech: { text: "Hello", seq: 1, interim: true } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ userSpeech: { text: "Hello there.", seq: 1, interim: false } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ userSpeech: { text: "Hello there.", seq: 1, interim: false } })));
              // Multi-chunk assistant reply with 5 audio_timing frames and 2 voice_audio chunks.
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ voiceTranscript: { text: "Hello to ", seq: 1, audioMs: 120 } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ audioTiming: { seq: 1, audioMs: 120, playbackSpeed: 1.0 } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ audioTiming: { seq: 1, audioMs: 240, playbackSpeed: 1.0 } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ voiceAudio: new Uint8Array([1, 2, 3, 4]) })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ audioTiming: { seq: 1, audioMs: 360, playbackSpeed: 1.0 } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ voiceTranscript: { text: "you!", seq: 1, audioMs: 480 } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ voiceAudio: new Uint8Array([5, 6, 7, 8]) })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ audioTiming: { seq: 1, audioMs: 480, playbackSpeed: 1.0 } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ audioTiming: { seq: 1, audioMs: 520, playbackSpeed: 1.0 } })));
            } else {
              // Second turn is interrupted by clear_audio before idle settle: must emit interrupted, not turnComplete.
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ voiceTranscript: { text: "Wait...", seq: 2, audioMs: 80 } })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ voiceAudio: new Uint8Array([9, 10]) })));
              stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ clearAudio: true })));
            }
          }
        }
      });
      stream.on("end", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const g = await boot(token, { streamVoiceTurnIdleMs: 50 });
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const received: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    ws.send(JSON.stringify({ setup: { model: GEMINI_LIVE_NATIVE_VOICE_MODEL } }));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("setupComplete timeout")), 2_000);
      const check = () => {
        if (received.some((m) => m.setupComplete !== undefined)) {
          clearTimeout(timer);
          resolve();
        } else setTimeout(check, 10);
      };
      check();
    });

    ws.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: Buffer.from([1, 2, 3, 4]).toString("base64") }],
        },
      }),
    );

    // Wait for the single idle-settled turnComplete after all chunks arrive.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("turnComplete timeout")), 2_000);
      const check = () => {
        if (received.some((m) => (m.serverContent as Record<string, unknown> | undefined)?.turnComplete === true)) {
          clearTimeout(timer);
          resolve();
        } else setTimeout(check, 10);
      };
      check();
    });

    const inputTrans = received.filter(
      (m) => (m.serverContent as Record<string, unknown> | undefined)?.inputTranscription !== undefined,
    );
    expect(inputTrans).toEqual([
      { serverContent: { inputTranscription: { text: "Hello there.", finished: true } } },
    ]);

    const outputTrans = received.filter(
      (m) => (m.serverContent as Record<string, unknown> | undefined)?.outputTranscription !== undefined,
    );
    expect(outputTrans).toEqual([
      { serverContent: { outputTranscription: { text: "Hello to " } } },
      { serverContent: { outputTranscription: { text: "you!" } } },
    ]);

    const audioTurns = received.filter(
      (m) => (m.serverContent as Record<string, unknown> | undefined)?.modelTurn !== undefined,
    );
    expect(audioTurns).toHaveLength(2);

    const turnCompletes = received.filter(
      (m) => (m.serverContent as Record<string, unknown> | undefined)?.turnComplete === true,
    );
    expect(turnCompletes).toHaveLength(1);
    // turnComplete must arrive AFTER both audio chunks and both transcript chunks.
    expect(received.at(-1)).toEqual({ serverContent: { turnComplete: true } });

    // Trigger second turn that gets barged in via clear_audio.
    const beforeSecond = received.length;
    ws.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: Buffer.from([5, 6, 7, 8]).toString("base64") }],
        },
      }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    const secondFrames = received.slice(beforeSecond);
    expect(secondFrames.some((m) => (m.serverContent as Record<string, unknown> | undefined)?.interrupted === true)).toBe(true);
    expect(secondFrames.some((m) => (m.serverContent as Record<string, unknown> | undefined)?.turnComplete === true)).toBe(false);
    ws.close();
  });

  test("StreamVoice buffers turnComplete:false context, flushes combined UserTranscript + silence mic_audio pulse on turnComplete:true, and triggers audio reply", async () => {
    const token = { value: "" };
    const svRequests: Array<ReturnType<typeof decodeStreamVoiceRequest>> = [];
    streamHandler = (stream) => {
      const splitter = new GrpcFrameSplitter();
      let sentListening = false;
      let sawUserTranscript = false;
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const req = decodeStreamVoiceRequest(frame.payload);
          svRequests.push(req);
          if (req.setup && !sentListening) {
            sentListening = true;
            stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
            stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.LISTENING } })));
          } else if (req.userTranscript?.isFinal) {
            sawUserTranscript = true;
          } else if (req.micAudio && sawUserTranscript) {
            sawUserTranscript = false;
            stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ voiceAudio: new Uint8Array([11, 22, 33, 44]) })));
            stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ voiceTranscript: { text: "Gemini chiming in!", seq: 1, audioMs: 160 } })));
          }
        }
      });
      stream.on("end", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const g = await boot(token, { streamVoiceTurnIdleMs: 30 });
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const received: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    ws.send(
      JSON.stringify({
        setup: {
          model: GEMINI_LIVE_NATIVE_VOICE_MODEL,
          generationConfig: { responseModalities: ["AUDIO"] },
        },
      }),
    );

    await new Promise<void>((resolve) => {
      const check = () => {
        if (received.some((m) => m.setupComplete !== undefined)) resolve();
        else setTimeout(check, 10);
      };
      check();
    });

    // Silent peer context shares (turnComplete: false) buffer without triggering upstream frames.
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "[Codex Voice]: Doing great!" }] }],
          turnComplete: false,
        },
      }),
    );
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "[Grok Eve]: All good here too!" }] }],
          turnComplete: false,
        },
      }),
    );
    await Bun.sleep(40);
    expect(svRequests.filter((r) => r.userTranscript !== undefined)).toHaveLength(0);

    // Final handoff turn (turnComplete: true) flushes buffered context + prompt and appends a 100ms PCM silence pulse.
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: 'User asked: "How\'s it going?". Please respond concisely.' }] }],
          turnComplete: true,
        },
      }),
    );

    await new Promise<void>((resolve) => {
      const check = () => {
        if (received.some((m) => (m.serverContent as { turnComplete?: boolean } | undefined)?.turnComplete === true)) resolve();
        else setTimeout(check, 10);
      };
      check();
    });

    expect(svRequests[0]!.setup?.sendsUserTranscript).toBe(true);
    const transcripts = svRequests.filter((r) => r.userTranscript !== undefined);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]!.userTranscript?.isFinal).toBe(true);
    expect(transcripts[0]!.userTranscript?.text).toBe(
      '[Codex Voice]: Doing great!\n[Grok Eve]: All good here too!\nUser asked: "How\'s it going?". Please respond concisely.',
    );
    const micFrames = svRequests.filter((r) => r.micAudio !== undefined);
    expect(micFrames).toHaveLength(1);
    expect(micFrames[0]!.micAudio?.byteLength).toBe(3_200);
    expect(micFrames[0]!.micSeq).toBe(1);
    expect(
      received.some(
        (m) =>
          (m.serverContent as { outputTranscription?: { text?: string } } | undefined)?.outputTranscription?.text ===
          "Gemini chiming in!",
      ),
    ).toBe(true);

    // audioStreamEnd also sends a trailing 100ms silence pulse so PTT release commits cleanly.
    ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    await Bun.sleep(40);
    const micFramesAfterEnd = svRequests.filter((r) => r.micAudio !== undefined);
    expect(micFramesAfterEnd).toHaveLength(2);
    expect(micFramesAfterEnd[1]!.micSeq).toBe(2);
    ws.close();
  });

  test("StreamVoice keeps buffered turnComplete:false context across barge-in (clear_audio) and turn-end", async () => {
    const token = { value: "" };
    const svRequests: Array<ReturnType<typeof decodeStreamVoiceRequest>> = [];
    let upstreamStream: ServerHttp2Stream | undefined;
    streamHandler = (stream) => {
      upstreamStream = stream;
      const splitter = new GrpcFrameSplitter();
      let sentListening = false;
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const req = decodeStreamVoiceRequest(frame.payload);
          svRequests.push(req);
          if (req.setup && !sentListening) {
            sentListening = true;
            stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
            stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.LISTENING } })));
          }
        }
      });
      stream.on("end", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const g = await boot(token, { streamVoiceTurnIdleMs: 60 });
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const received: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });

    const waitFor = (predicate: () => boolean, label: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 2_000);
        const check = () => {
          if (predicate()) {
            clearTimeout(timer);
            resolve();
          } else {
            setTimeout(check, 10);
          }
        };
        check();
      });

    ws.send(JSON.stringify({ setup: { model: GEMINI_LIVE_NATIVE_VOICE_MODEL } }));
    await waitFor(() => received.some((m) => m.setupComplete !== undefined), "setupComplete");

    // 1. Buffer context, then trigger barge-in via clear_audio. The context is kept, not dropped.
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "[Peer]: stale barge-in context" }] }],
          turnComplete: false,
        },
      }),
    );
    await Bun.sleep(20);
    upstreamStream!.write(encodeGrpcFrame(encodeStreamVoiceResponse({ clearAudio: true })));
    await waitFor(
      () => received.some((m) => (m.serverContent as { interrupted?: boolean } | undefined)?.interrupted === true),
      "interrupted",
    );

    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "Fresh round after barge-in" }] }],
          turnComplete: true,
        },
      }),
    );
    await waitFor(() => svRequests.filter((r) => r.userTranscript !== undefined).length === 1, "first userTranscript");
    const firstTranscript = svRequests.filter((r) => r.userTranscript !== undefined)[0]!.userTranscript!.text;
    expect(firstTranscript).toBe("[Peer]: stale barge-in context\nFresh round after barge-in");

    // 2. Start an assistant turn, buffer context mid-turn, then finish the turn via idle settle.
    upstreamStream!.write(
      encodeGrpcFrame(encodeStreamVoiceResponse({ voiceTranscript: { text: "Assistant reply", seq: 1, audioMs: 120 } })),
    );
    await waitFor(
      () =>
        received.some(
          (m) =>
            (m.serverContent as { outputTranscription?: { text?: string } } | undefined)?.outputTranscription?.text ===
            "Assistant reply",
        ),
      "assistant output",
    );
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "[Peer]: stale turn-end context" }] }],
          turnComplete: false,
        },
      }),
    );
    await waitFor(
      () => received.some((m) => (m.serverContent as { turnComplete?: boolean } | undefined)?.turnComplete === true),
      "turnComplete",
    );

    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: "Fresh round after turn-end" }] }],
          turnComplete: true,
        },
      }),
    );
    await waitFor(() => svRequests.filter((r) => r.userTranscript !== undefined).length === 2, "second userTranscript");
    const secondTranscript = svRequests.filter((r) => r.userTranscript !== undefined)[1]!.userTranscript!.text;
    expect(secondTranscript).toBe("[Peer]: stale turn-end context\nFresh round after turn-end");

    ws.close();
  });

  test("StreamVoice emits turnComplete for a pending user turn that returns to LISTENING with no output", async () => {
    const token = { value: "" };
    const svRequests: Array<ReturnType<typeof decodeStreamVoiceRequest>> = [];
    let upstreamStream: ServerHttp2Stream | undefined;
    streamHandler = (stream) => {
      upstreamStream = stream;
      const splitter = new GrpcFrameSplitter();
      let sentListening = false;
      stream.on("data", (chunk: Buffer) => {
        for (const frame of splitter.push(new Uint8Array(chunk))) {
          const req = decodeStreamVoiceRequest(frame.payload);
          svRequests.push(req);
          if (req.setup && !sentListening) {
            sentListening = true;
            stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
            stream.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.LISTENING } })));
          }
        }
      });
      stream.on("end", () => {
        if (!stream.closed && !stream.destroyed) stream.end();
      });
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    };

    const g = await boot(token, { streamVoiceTurnIdleMs: 30, streamVoiceEmptyTurnMs: 40 });
    const ws = await openWs(`ws://127.0.0.1:${g.port}/gem-live/v1beta/live`, {
      "x-goog-api-key": token.value,
    });
    const received: Array<Record<string, unknown>> = [];
    ws.addEventListener("message", (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    });
    const isTurnComplete = (m: Record<string, unknown>) =>
      (m.serverContent as { turnComplete?: boolean } | undefined)?.turnComplete === true;
    const waitFor = (predicate: () => boolean, label: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 2_000);
        const check = () => {
          if (predicate()) {
            clearTimeout(timer);
            resolve();
          } else {
            setTimeout(check, 10);
          }
        };
        check();
      });

    ws.send(JSON.stringify({ setup: { model: GEMINI_LIVE_NATIVE_VOICE_MODEL } }));
    await waitFor(() => received.some((m) => m.setupComplete !== undefined), "setupComplete");

    // No LISTENING status yet and no output: nothing completes the turn.
    ws.send(
      JSON.stringify({
        clientContent: { turns: [{ role: "user", parts: [{ text: "Say something" }] }], turnComplete: true },
      }),
    );
    await waitFor(() => svRequests.some((r) => r.userTranscript?.isFinal === true), "userTranscript");
    await Bun.sleep(80);
    expect(received.filter(isTurnComplete)).toHaveLength(0);

    // Upstream returns to LISTENING with zero output: the bridge completes the empty turn once.
    upstreamStream!.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.LISTENING } })));
    await waitFor(() => received.some(isTurnComplete), "empty turnComplete");
    await Bun.sleep(100);
    expect(received.filter(isTurnComplete)).toHaveLength(1);

    // A turn that does produce output completes through the normal idle settle only (no extra empty turn).
    ws.send(
      JSON.stringify({
        clientContent: { turns: [{ role: "user", parts: [{ text: "Say more" }] }], turnComplete: true },
      }),
    );
    await waitFor(() => svRequests.filter((r) => r.userTranscript?.isFinal === true).length === 2, "second userTranscript");
    upstreamStream!.write(encodeGrpcFrame(encodeStreamVoiceResponse({ status: { state: STREAM_VOICE_STATE.LISTENING } })));
    upstreamStream!.write(
      encodeGrpcFrame(encodeStreamVoiceResponse({ voiceTranscript: { text: "Here is more", seq: 7, audioMs: 120 } })),
    );
    await waitFor(() => received.filter(isTurnComplete).length === 2, "output turnComplete");
    await Bun.sleep(100);
    expect(received.filter(isTurnComplete)).toHaveLength(2);
    ws.close();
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

  test("records gateway_usage ledger rows with vendor pricing from Gemini Live usageMetadata without logging audio or transcript content", async () => {
    const loggedLines: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      loggedLines.push(args.map((a) => String(a)).join(" "));
    });
    const recordedRows: UsageRow[] = [];
    const origAppend = store.appendUsage.bind(store);
    const appendSpy = spyOn(store, "appendUsage").mockImplementation(async (rows: UsageRow[]) => {
      recordedRows.push(...rows);
      await origAppend(rows);
    });
    const secretTranscript = "SYNTHETIC_FIXTURE_PRIVATE_TRANSCRIPT_SHOULD_NOT_BE_LOGGED";

    const waitUntil = async (cond: () => boolean, label: string, timeoutMs = 3_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await Bun.sleep(10);
      }
    };

    try {
      streamHandler = (stream, _headers, call) => {
        const splitter = new GrpcFrameSplitter();
        let responded = false;
        let turnNum = 0;

        stream.on("data", (chunk: Buffer) => {
          for (const frame of splitter.push(new Uint8Array(chunk))) {
            const msg = decodeClientMessage(frame.payload);
            call.messages.push(msg);
            if (msg.setup && !responded) {
              responded = true;
              stream.respond({ ":status": 200, "content-type": "application/grpc" }, { waitForTrailers: true });
              stream.write(encodeGrpcFrame(encodeServerMessage({ setupComplete: {} })));
            } else if (msg.realtimeInput) {
              turnNum += 1;
              if (turnNum === 1) {
                // Turn 1: usageMetadata combined on the turnComplete frame (with cached + thoughts tokens).
                stream.write(
                  encodeGrpcFrame(
                    encodeServerMessage({
                      serverContent: {
                        outputTranscription: { text: secretTranscript, finished: true },
                        turnComplete: true,
                      },
                      usageMetadata: {
                        promptTokenCount: 1_000,
                        cachedContentTokenCount: 200,
                        responseTokenCount: 300,
                        thoughtsTokenCount: 50,
                        totalTokenCount: 1_350,
                      },
                    }),
                  ),
                );
              } else {
                // Turn 2: turnComplete followed by a standalone usageMetadata frame carrying audio modality breakdown.
                stream.write(
                  encodeGrpcFrame(
                    encodeServerMessage({
                      serverContent: { turnComplete: true },
                    }),
                  ),
                );
                stream.write(
                  encodeGrpcFrame(
                    encodeServerMessage({
                      usageMetadata: {
                        promptTokensDetails: [
                          { modality: "AUDIO", tokenCount: 500 },
                          { modality: "TEXT", tokenCount: 100 },
                        ],
                        responseTokensDetails: [{ modality: "AUDIO", tokenCount: 200 }],
                        cachedContentTokenCount: 100,
                      },
                    }),
                  ),
                );
              }
            }
          }
        });
        stream.on("end", () => {
          call.endedByClient = true;
          if (!stream.closed && !stream.destroyed) stream.end();
        });
        stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
      };

      const tok = { value: "" };
      const gw = await boot(tok);
      const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/${geminiApp.name}/v1beta/live`, {
        headers: {
          authorization: `Bearer ${tok.value}`,
          "x-session-id": "sess-gemini-live-1",
          "x-ais-project": "DynacomSolutions/AiSwitcher",
          "user-agent": "antigravity/cli/1.5.20 (SYNTHETIC)",
        },
      } as never);

      const received: Array<Record<string, unknown>> = [];
      ws.addEventListener("message", (ev) => {
        received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      });

      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
      });

      ws.send(JSON.stringify({ setup: { model: "models/gemini-3.8-flash" } }));
      await waitUntil(() => received.some((m) => "setupComplete" in m), "setupComplete");

      const pcm = Buffer.from([1, 2, 3, 4]).toString("base64");
      ws.send(JSON.stringify({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcm } } }));
      await waitUntil(() => received.filter((m) => "usageMetadata" in m).length >= 1, "turn 1 usageMetadata");

      ws.send(JSON.stringify({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcm } } }));
      await waitUntil(() => received.filter((m) => "usageMetadata" in m).length >= 2, "turn 2 usageMetadata");

      ws.close();
      await gw.stop();
      gateways = gateways.filter((g) => g !== gw);

      const liveRows = recordedRows.filter((r) => r.provider === "gemini" && r.routeKind === "model");
      expect(liveRows).toHaveLength(2);

      // gemini-3.8-flash rates: input 0.75/1M, output 3.75/1M, cacheRead 0.075/1M.
      // Turn 1: input=800 (1000-200), cacheRead=200, output=350 (300+50).
      expect(liveRows[0]).toMatchObject({
        app: geminiApp.name,
        provider: "gemini",
        identity: "m1",
        model: "gemini-3.8-flash",
        inputTokens: 800,
        outputTokens: 350,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
        status: "ok",
        httpStatus: 200,
        streamed: true,
        sessionKey: "sess-gemini-live-1",
        client: "antigravity",
        project: "dynacomsolutions/aiswitcher",
        stopReason: "turn_complete",
        routeKind: "model",
      });
      const expectedCost1 = (800 * 0.75 + 350 * 3.75 + 200 * 0.075) / 1_000_000;
      expect(liveRows[0]!.estCostUsd).toBeCloseTo(expectedCost1, 10);

      // Turn 2: prompt from modality details = 600, cached = 100 -> input=500, cacheRead=100, output=200.
      expect(liveRows[1]).toMatchObject({
        app: geminiApp.name,
        provider: "gemini",
        identity: "m1",
        model: "gemini-3.8-flash",
        inputTokens: 500,
        outputTokens: 200,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        stopReason: "usage_metadata",
        routeKind: "model",
      });
      const expectedCost2 = (500 * 0.75 + 200 * 3.75 + 100 * 0.075) / 1_000_000;
      expect(liveRows[1]!.estCostUsd).toBeCloseTo(expectedCost2, 10);

      // Audio and transcript content must never appear in ledger rows or logs.
      expect(JSON.stringify(liveRows)).not.toContain(secretTranscript);
      expect(loggedLines.join("\n")).not.toContain(secretTranscript);
    } finally {
      appendSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
