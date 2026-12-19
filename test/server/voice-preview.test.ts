import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.ts";
import {
  VOICE_PROVIDERS,
  canonicalVoiceForProvider,
  filterVoicesForProvider,
  isValidVoiceForProvider,
  normalizeVoiceForProvider,
  type VoiceRoutesDeps,
} from "../../src/server/voice.ts";
import {
  GEMINI_PREVIEW_SILENCE_100MS_BASE64,
  GEMINI_PREVIEW_TRIGGER_CACHE_FILE,
  GEMINI_PREVIEW_TRIGGER_CHUNK_BYTES,
  GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64,
  GEMINI_PREVIEW_TRIGGER_MAX_BYTES,
  GEMINI_PREVIEW_TRIGGER_TEXT,
  VOICE_PREVIEW_DEFAULT_TIMEOUT_MS,
  VOICE_PREVIEW_HEADER_BYTES,
  chunkPcm16ForGeminiTrigger,
  createVoicePreviewService,
  downsamplePcm16To16k,
  encodePcm16Wav,
  extractGeminiTriggerPcm16FromWav,
  fetchCodexSettingsVoicePreview,
  generateGeminiSpeechCueChunks,
  isValidWavBuffer,
  synthesizeVoicePreviewViaGateway,
  voicePreviewSampleText,
} from "../../src/server/voice-preview.ts";
import {
  FALLBACK_PROVIDERS,
  buildCodexSessionUpdate,
  createDefaultAgents,
  filterVoicesForProvider as filterFrontendVoicesForProvider,
  normalizeVoiceForProvider as normalizeFrontendVoiceForProvider,
  voiceHintForProvider,
} from "../../apps/web/src/features/voice/model.ts";

const CONSOLE_TOKEN = "console-test-token-SYNTHETIC_FIXTURE";
const ADMIN_TOKEN = "admin-test-token-SYNTHETIC_FIXTURE";
const INSTANCE_TOKEN = "aisg_instance-token-SYNTHETIC_FIXTURE";

const EXPECTED_GEMINI_VOICES = [
  "Fola",
  "Arlo",
  "Cleo",
  "Finn",
  "Gero",
  "Lora",
  "Neno",
  "Olin",
  "Tari",
  "Zephyr",
] as const;

const EXPECTED_CODEX_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
] as const;

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempCacheDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ais-voice-preview-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeApp(voice: VoiceRoutesDeps) {
  return createApp({
    token: CONSOLE_TOKEN,
    port: 47123,
    startedAt: Date.now(),
    voice,
  });
}

function authedHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Host: "127.0.0.1:47123",
    Authorization: `Bearer ${CONSOLE_TOKEN}`,
    ...extra,
  };
}

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  binaryType = "arraybuffer";
  readonly sent: unknown[] = [];
  readonly sentBinary: Uint8Array[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly protocols: string[];

  constructor(url: string, headers: Record<string, string>, protocols: string[] = []) {
    super();
    this.url = url;
    this.headers = headers;
    this.protocols = protocols;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  emitJson(payload: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
  }

  emitBinary(bytes: Uint8Array): void {
    const copy = bytes.slice();
    this.dispatchEvent(new MessageEvent("message", { data: copy.buffer }));
  }

  emitError(message?: string): void {
    const ev = new Event("error") as Event & { message?: string };
    if (message !== undefined) ev.message = message;
    this.dispatchEvent(ev);
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data === "string") {
      this.sent.push(JSON.parse(data));
      return;
    }
    if (data instanceof Uint8Array) {
      this.sentBinary.push(data.slice());
      return;
    }
    this.sentBinary.push(new Uint8Array(data.slice(0)));
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.closedWith = { code, reason };
    this.dispatchEvent(new CloseEvent("close", { code: code ?? 1000, reason: reason ?? "" }));
  }
}

describe("Voice catalogs and legacy normalisation", () => {
  test("OpenAI/Codex catalog contains exact 10 valid Realtime voices and excludes ember", () => {
    const backendCodex = VOICE_PROVIDERS.find((p) => p.id === "codex");
    const frontendCodex = FALLBACK_PROVIDERS.find((p) => p.id === "codex");

    expect(backendCodex?.voices).toEqual([...EXPECTED_CODEX_VOICES]);
    expect(frontendCodex?.voices).toEqual([...EXPECTED_CODEX_VOICES]);
    expect(backendCodex?.voices).not.toContain("ember");
    expect(frontendCodex?.voices).not.toContain("ember");
    expect(backendCodex?.voices).toContain("marin");
    expect(backendCodex?.voices).toContain("cedar");
  });

  test("Grok and Gemini voice catalogs match between backend and frontend", () => {
    const backendGrok = VOICE_PROVIDERS.find((p) => p.id === "grok");
    const frontendGrok = FALLBACK_PROVIDERS.find((p) => p.id === "grok");
    expect(backendGrok?.voices).toEqual(["Eve", "Ara", "Rex", "Sal", "Leo"]);
    expect(frontendGrok?.voices).toEqual(["Eve", "Ara", "Rex", "Sal", "Leo"]);

    const backendGemini = VOICE_PROVIDERS.find((p) => p.id === "gemini");
    const frontendGemini = FALLBACK_PROVIDERS.find((p) => p.id === "gemini");
    expect(backendGemini?.defaultVoice).toBe("Fola");
    expect(frontendGemini?.defaultVoice).toBe("Fola");
    expect(backendGemini?.voices).toEqual([...EXPECTED_GEMINI_VOICES]);
    expect(frontendGemini?.voices).toEqual([...EXPECTED_GEMINI_VOICES]);
    const defaultGeminiAgent = createDefaultAgents().find((a) => a.provider === "gemini");
    expect(defaultGeminiAgent?.voice).toBe("Fola");
    for (const voice of EXPECTED_GEMINI_VOICES) {
      expect(voiceHintForProvider("gemini", voice)).toBeTruthy();
    }
  });

  test("all 10 Antigravity Gemini voices are allowed and legacy public-API aliases map cleanly", async () => {
    for (const voice of EXPECTED_GEMINI_VOICES) {
      expect(canonicalVoiceForProvider("gemini", voice)).toBe(voice);
      expect(canonicalVoiceForProvider("gemini", voice.toLowerCase())).toBe(voice);
      expect(isValidVoiceForProvider("gemini", voice)).toBe(true);
      expect(normalizeVoiceForProvider("gemini", voice)).toBe(voice);
      expect(normalizeFrontendVoiceForProvider("gemini", voice)).toBe(voice);
    }

    const legacyMap: Record<string, string> = {
      Puck: "Finn",
      Charon: "Neno",
      Fenrir: "Arlo",
      Aoede: "Cleo",
      Kore: "Fola",
    };
    for (const [legacy, expected] of Object.entries(legacyMap)) {
      expect(canonicalVoiceForProvider("gemini", legacy)).toBe(expected);
      expect(canonicalVoiceForProvider("gemini", legacy.toLowerCase())).toBe(expected);
      expect(normalizeVoiceForProvider("gemini", legacy)).toBe(expected);
      expect(normalizeFrontendVoiceForProvider("gemini", legacy)).toBe(expected);
    }

    expect(filterVoicesForProvider("gemini", ["Puck", "Fola", "Kore", "Charon", "Neno", "Zephyr"])).toEqual([
      "Finn",
      "Fola",
      "Neno",
      "Zephyr",
    ]);
    expect(filterFrontendVoicesForProvider("gemini", ["Fenrir", "Aoede", "Arlo", "Zephyr"])).toEqual([
      "Arlo",
      "Cleo",
      "Zephyr",
    ]);

    const cacheDir = await makeTempCacheDir();
    const synthesized: string[] = [];
    const app = makeApp({
      preview: {
        cacheDir,
        synthesize: async (req) => {
          synthesized.push(req.voice);
          return encodePcm16Wav(new Uint8Array(64));
        },
      },
    });

    for (const voice of EXPECTED_GEMINI_VOICES) {
      const res = await app.request(`/api/voice/preview?provider=gemini&voice=${encodeURIComponent(voice)}`, {
        headers: authedHeaders(),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("audio/wav");
      expect(res.headers.get("x-voice-preview-cache")).toBe("miss");
    }
    expect(synthesized).toEqual([...EXPECTED_GEMINI_VOICES]);

    // Legacy alias hits the mapped canonical voice cache entry.
    const aliasRes = await app.request("/api/voice/preview?provider=gemini&voice=Puck", {
      headers: authedHeaders(),
    });
    expect(aliasRes.status).toBe(200);
    expect(aliasRes.headers.get("x-voice-preview-cache")).toBe("hit");
    expect(synthesized).toHaveLength(EXPECTED_GEMINI_VOICES.length);

    // Object.prototype property names must be rejected cleanly without throwing.
    for (const protoKey of ["constructor", "__proto__", "toString"]) {
      expect(canonicalVoiceForProvider("gemini", protoKey)).toBeUndefined();
      expect(isValidVoiceForProvider("gemini", protoKey)).toBe(false);
      expect(normalizeVoiceForProvider("gemini", protoKey)).toBe("Fola");
      expect(normalizeFrontendVoiceForProvider("gemini", protoKey)).toBe("Fola");
      const res = await app.request(`/api/voice/preview?provider=gemini&voice=${encodeURIComponent(protoKey)}`, {
        headers: authedHeaders(),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("unsupported voice");
    }
    expect(filterVoicesForProvider("gemini", ["constructor", "__proto__", "toString", "Fola"])).toEqual(["Fola"]);
    expect(filterFrontendVoicesForProvider("gemini", ["constructor", "__proto__", "toString", "Fola"])).toEqual([
      "Fola",
    ]);
  });

  test("legacy invalid voice 'ember' falls back cleanly to provider default in backend and frontend", () => {
    expect(canonicalVoiceForProvider("codex", "ember")).toBeUndefined();
    expect(canonicalVoiceForProvider("codex", "MARIN")).toBe("marin");
    expect(normalizeVoiceForProvider("codex", "ember")).toBe("alloy");
    expect(normalizeVoiceForProvider("codex", "cedar")).toBe("cedar");
    expect(normalizeVoiceForProvider("grok", "unknown-voice")).toBe("Eve");
    expect(normalizeVoiceForProvider("gemini", "ember")).toBe("Fola");

    expect(filterVoicesForProvider("codex", ["ember", "breeze", "marin", "CEDAR", "marin"])).toEqual([
      "marin",
      "cedar",
    ]);

    expect(normalizeFrontendVoiceForProvider("codex", "ember")).toBe("alloy");
    expect(normalizeFrontendVoiceForProvider("codex", "marin")).toBe("marin");
    expect(filterFrontendVoicesForProvider("codex", ["ember", "cedar", "breeze"])).toEqual(["cedar"]);

    const update = buildCodexSessionUpdate({
      voice: "ember",
      turnDetection: null,
    }) as { session: { audio: { output: { voice: string } } } };
    expect(update.session.audio.output.voice).toBe("alloy");
  });

  test("GET /api/voice/codex/voices strips legacy consumer voices like 'ember' and falls back to catalog", async () => {
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-codex/instance-token" && init?.method === "POST") {
        return Response.json({ token: INSTANCE_TOKEN });
      }
      if (url === "https://gw.example.com/gateway/ais-voice-codex/settings/voices") {
        return Response.json({ voices: [{ id: "ember" }, { id: "breeze" }, { id: "cove" }] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      fetch: mockFetch,
    });

    const res = await app.request("/api/voice/codex/voices", { headers: authedHeaders() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { voices: string[]; source: string };
    expect(body.source).toBe("default");
    expect(body.voices).toEqual([...EXPECTED_CODEX_VOICES]);
    expect(body.voices).not.toContain("ember");
  });

  test("POST /api/voice/session normalises legacy 'ember' voice to 'alloy'", async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "active" }],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      fetch: mockFetch,
    });

    const res = await app.request("/api/voice/session", {
      method: "POST",
      headers: authedHeaders({ "Content-Type": "application/json", "X-AIS-Console": "1" }),
      body: JSON.stringify({ provider: "codex", voice: "ember" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: { voice: string } };
    expect(body.session.voice).toBe("alloy");
  });
});

describe("WAV header encoding", () => {
  test("encodePcm16Wav writes valid 44-byte RIFF/WAVE PCM16 mono 24 kHz header", () => {
    const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    const wav = encodePcm16Wav(pcm, 24_000, 1);

    expect(wav.byteLength).toBe(VOICE_PREVIEW_HEADER_BYTES + pcm.byteLength);
    expect(isValidWavBuffer(wav)).toBe(true);

    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + pcm.byteLength);
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe("WAVE");
    expect(new TextDecoder().decode(wav.subarray(12, 16))).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(24_000); // sampleRate
    expect(view.getUint32(28, true)).toBe(48_000); // byteRate
    expect(view.getUint16(32, true)).toBe(2); // blockAlign
    expect(view.getUint16(34, true)).toBe(16); // bitsPerSample
    expect(new TextDecoder().decode(wav.subarray(36, 40))).toBe("data");
    expect(view.getUint32(40, true)).toBe(pcm.byteLength);
    expect(Array.from(wav.subarray(VOICE_PREVIEW_HEADER_BYTES))).toEqual(Array.from(pcm));
  });

  test("voicePreviewSampleText formats spoken sample naturally", () => {
    expect(voicePreviewSampleText("alloy")).toBe("Hi, I'm Alloy. This is how I sound in your voice room.");
    expect(voicePreviewSampleText("Zephyr")).toBe("Hi, I'm Zephyr. This is how I sound in your voice room.");
  });
});

describe("GET /api/voice/preview", () => {
  test("validates auth, provider, voice catalog, and identity", async () => {
    const cacheDir = await makeTempCacheDir();
    const app = makeApp({
      preview: {
        cacheDir,
        synthesize: async () => encodePcm16Wav(new Uint8Array(64)),
      },
    });

    const unauth = await app.request("/api/voice/preview?provider=codex&voice=alloy", {
      headers: { Host: "127.0.0.1:47123" },
    });
    expect(unauth.status).toBe(401);

    const badProvider = await app.request("/api/voice/preview?provider=invalid&voice=alloy", {
      headers: authedHeaders(),
    });
    expect(badProvider.status).toBe(400);

    const missingVoice = await app.request("/api/voice/preview?provider=codex", {
      headers: authedHeaders(),
    });
    expect(missingVoice.status).toBe(400);

    const invalidEmber = await app.request("/api/voice/preview?provider=codex&voice=ember", {
      headers: authedHeaders(),
    });
    expect(invalidEmber.status).toBe(400);
    const emberBody = (await invalidEmber.json()) as { error: string };
    expect(emberBody.error).toContain("unsupported voice");
    expect(emberBody.error).toContain("marin");
    expect(emberBody.error).toContain("cedar");

    const badIdentity = await app.request("/api/voice/preview?provider=codex&voice=alloy&identity=../etc", {
      headers: authedHeaders(),
    });
    expect(badIdentity.status).toBe(400);
  });

  test("caches generated WAV clips on disk and deduplicates concurrent in-flight requests", async () => {
    const cacheDir = await makeTempCacheDir();
    let synthCalls = 0;
    let releaseSynth!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSynth = resolve;
    });

    const app = makeApp({
      preview: {
        cacheDir,
        synthesize: async ({ provider, voice }) => {
          synthCalls += 1;
          await gate;
          const marker = new TextEncoder().encode(`${provider}:${voice}`);
          return encodePcm16Wav(marker);
        },
      },
    });

    const p1 = app.request("/api/voice/preview?provider=codex&voice=marin", { headers: authedHeaders() });
    const p2 = app.request("/api/voice/preview?provider=codex&voice=MARIN", { headers: authedHeaders() });
    releaseSynth();

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(synthCalls).toBe(1);
    expect(res1.headers.get("content-type")).toBe("audio/wav");
    expect(res1.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(res1.headers.get("x-voice-preview-cache")).toBe("miss");

    const bytes1 = new Uint8Array(await res1.arrayBuffer());
    expect(isValidWavBuffer(bytes1)).toBe(true);

    // Cached file exists at <cacheDir>/codex-marin.wav
    const info = await stat(join(cacheDir, "codex-marin.wav"));
    expect(info.size).toBe(bytes1.byteLength);

    // Subsequent request is a disk cache hit with zero additional synthesis calls
    const res3 = await app.request("/api/voice/preview?provider=codex&voice=marin", { headers: authedHeaders() });
    expect(res3.status).toBe(200);
    expect(res3.headers.get("x-voice-preview-cache")).toBe("hit");
    expect(synthCalls).toBe(1);
  });

  test("synthesises via Codex, Grok, and Gemini StreamVoice gateway WebSockets and closes cleanly", async () => {
    const pcmChunk = Buffer.from(new Uint8Array([10, 20, 30, 40])).toString("base64");

    // 1. Codex Realtime WebSocket
    let codexSocket: FakeWebSocket | undefined;
    const codexSpec = VOICE_PROVIDERS.find((p) => p.id === "codex")!;
    const codexPromise = synthesizeVoicePreviewViaGateway(
      { provider: "codex", voice: "cedar", spec: codexSpec },
      {
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "agents-codex", provider: "codex", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      },
      {
        timeoutMs: 5_000,
        connectWebSocket: (url, headers) => {
          codexSocket = new FakeWebSocket(url, headers);
          queueMicrotask(() => {
            codexSocket!.open();
            codexSocket!.emitJson({ type: "response.output_audio.delta", delta: pcmChunk });
            codexSocket!.emitJson({ type: "response.output_audio.done" });
          });
          return codexSocket as unknown as WebSocket;
        },
      },
    );
    const codexWav = await codexPromise;
    expect(isValidWavBuffer(codexWav)).toBe(true);
    expect(codexSocket?.url).toBe("wss://gw.example.com/gateway/agents-codex/realtime?model=gpt-realtime-1.5");
    expect(codexSocket?.closedWith?.code).toBe(1000);
    expect(codexSocket?.sent[0]).toMatchObject({
      type: "session.update",
      session: { type: "realtime", audio: { output: { voice: "cedar" } } },
    });

    // 2. Grok Realtime WebSocket
    let grokSocket: FakeWebSocket | undefined;
    const grokSpec = VOICE_PROVIDERS.find((p) => p.id === "grok")!;
    const grokWav = await synthesizeVoicePreviewViaGateway(
      { provider: "grok", voice: "Eve", spec: grokSpec },
      {
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "agents-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      },
      {
        timeoutMs: 5_000,
        connectWebSocket: (url, headers) => {
          grokSocket = new FakeWebSocket(url, headers);
          queueMicrotask(() => {
            grokSocket!.open();
            grokSocket!.emitJson({ type: "response.output_audio.delta", delta: pcmChunk });
            grokSocket!.emitJson({ type: "response.done", response: { status: "completed" } });
          });
          return grokSocket as unknown as WebSocket;
        },
      },
    );
    expect(isValidWavBuffer(grokWav)).toBe(true);
    expect(grokSocket?.url).toBe("wss://gw.example.com/gateway/agents-grok/xai/v1/realtime");
    expect(grokSocket?.closedWith?.code).toBe(1000);

    // 3. Gemini native StreamVoice gRPC bridge WebSocket (no API key)
    let geminiSocket: FakeWebSocket | undefined;
    const geminiSpec = VOICE_PROVIDERS.find((p) => p.id === "gemini")!;
    const geminiWav = await synthesizeVoicePreviewViaGateway(
      { provider: "gemini", voice: "Zephyr", spec: geminiSpec },
      {
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      },
      {
        timeoutMs: 5_000,
        connectWebSocket: (url, headers) => {
          geminiSocket = new FakeWebSocket(url, headers);
          queueMicrotask(() => {
            geminiSocket!.open();
            geminiSocket!.emitJson({ setupComplete: {} });
            geminiSocket!.emitJson({
              serverContent: {
                modelTurn: {
                  parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcmChunk } }],
                },
                turnComplete: true,
              },
            });
          });
          return geminiSocket as unknown as WebSocket;
        },
      },
    );
    expect(isValidWavBuffer(geminiWav)).toBe(true);
    expect(geminiSocket?.url).toBe("wss://gw.example.com/gateway/agents-gemini/v1beta/live");
    expect(geminiSocket?.closedWith?.code).toBe(1000);
    expect(geminiSocket?.sent[0]).toMatchObject({
      setup: {
        model: "models/antigravity-voice",
        generationConfig: {
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Zephyr" } } },
        },
      },
    });
  });

  test("enforces bounded timeout and closes upstream WebSocket", async () => {
    let hungSocket: FakeWebSocket | undefined;
    const codexSpec = VOICE_PROVIDERS.find((p) => p.id === "codex")!;
    await expect(
      synthesizeVoicePreviewViaGateway(
        { provider: "codex", voice: "alloy", spec: codexSpec },
        {
          proxyUrl: "https://gw.example.com/gateway",
          app: { name: "agents-codex", provider: "codex", target: { kind: "pool" }, state: "active" },
          token: INSTANCE_TOKEN,
        },
        {
          timeoutMs: 40,
          connectWebSocket: (url, headers) => {
            hungSocket = new FakeWebSocket(url, headers);
            queueMicrotask(() => hungSocket!.open());
            return hungSocket as unknown as WebSocket;
          },
        },
      ),
    ).rejects.toThrow("timed out");
    expect(hungSocket?.closedWith?.code).toBe(1000);
  });

  test("fails immediately when Gemini sends turnComplete with no audio", async () => {
    let geminiSocket: FakeWebSocket | undefined;
    const geminiSpec = VOICE_PROVIDERS.find((p) => p.id === "gemini")!;
    const startedAt = Date.now();
    await expect(
      synthesizeVoicePreviewViaGateway(
        { provider: "gemini", voice: "Zephyr", spec: geminiSpec },
        {
          proxyUrl: "https://gw.example.com/gateway",
          app: { name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
          token: INSTANCE_TOKEN,
        },
        {
          timeoutMs: 10_000,
          connectWebSocket: (url, headers) => {
            geminiSocket = new FakeWebSocket(url, headers);
            queueMicrotask(() => {
              geminiSocket!.open();
              geminiSocket!.emitJson({ setupComplete: {} });
              geminiSocket!.emitJson({
                serverContent: {
                  turnComplete: true,
                },
              });
            });
            return geminiSocket as unknown as WebSocket;
          },
        },
      ),
    ).rejects.toThrow("Gemini voice preview produced no audio");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(geminiSocket?.closedWith?.code).toBe(1000);
  });

  test("Codex falls back across /realtime (GA -> beta-v1) and /v1/realtime (beta-v1) on handshake failure", async () => {
    const pcmChunk = Buffer.from(new Uint8Array([1, 2, 3, 4])).toString("base64");
    const codexSpec = VOICE_PROVIDERS.find((p) => p.id === "codex")!;
    const attempts: FakeWebSocket[] = [];

    const wav = await synthesizeVoicePreviewViaGateway(
      { provider: "codex", voice: "alloy", spec: codexSpec },
      {
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "agents-codex", provider: "codex", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      },
      {
        timeoutMs: 5_000,
        connectWebSocket: (url, headers) => {
          const sock = new FakeWebSocket(url, headers);
          attempts.push(sock);
          const idx = attempts.length;
          queueMicrotask(() => {
            if (idx < 3) {
              sock.emitError("Expected 101 status code: 502");
              return;
            }
            sock.open();
            sock.emitJson({ type: "response.audio.delta", delta: pcmChunk });
            sock.emitJson({ type: "response.audio.done" });
          });
          return sock as unknown as WebSocket;
        },
      },
    );

    expect(isValidWavBuffer(wav)).toBe(true);
    expect(attempts).toHaveLength(3);
    expect(attempts[0]?.url).toBe("wss://gw.example.com/gateway/agents-codex/realtime?model=gpt-realtime-1.5");
    expect(attempts[0]?.headers["openai-beta"]).toBeUndefined();
    expect(attempts[1]?.url).toBe("wss://gw.example.com/gateway/agents-codex/realtime?model=gpt-realtime-1.5");
    expect(attempts[1]?.headers["openai-beta"]).toBe("realtime=v1");
    expect(attempts[2]?.url).toBe("wss://gw.example.com/gateway/agents-codex/v1/realtime?model=gpt-realtime-1.5");
    expect(attempts[2]?.headers["openai-beta"]).toBe("realtime=v1");
    expect(attempts[2]?.sent[0]).toMatchObject({
      type: "session.update",
      session: { voice: "alloy", modalities: ["audio", "text"], output_audio_format: "pcm16" },
    });
    expect(attempts[2]?.sent[2]).toMatchObject({
      type: "response.create",
      response: { modalities: ["audio", "text"] },
    });
  });

  test("Codex handshake errors report stage and redact tokens", async () => {
    const codexSpec = VOICE_PROVIDERS.find((p) => p.id === "codex")!;
    await expect(
      synthesizeVoicePreviewViaGateway(
        { provider: "codex", voice: "alloy", spec: codexSpec },
        {
          proxyUrl: "https://gw.example.com/gateway",
          app: { name: "agents-codex", provider: "codex", target: { kind: "pool" }, state: "active" },
          token: INSTANCE_TOKEN,
        },
        {
          timeoutMs: 5_000,
          connectWebSocket: (url, headers) => {
            const sock = new FakeWebSocket(url, headers);
            queueMicrotask(() => {
              sock.emitError(`Expected 101 status code: 502 Bearer ${INSTANCE_TOKEN}`);
            });
            return sock as unknown as WebSocket;
          },
        },
      ),
    ).rejects.toThrow(/stage=connecting.*Expected 101 status code: 502 Bearer <redacted>/);
  });

  test("Gemini sends agentName + sample text in setup, then streams speech-like cue followed by silence after setupComplete", async () => {
    const pcmChunk = Buffer.from(new Uint8Array([9, 8, 7, 6])).toString("base64");
    const geminiSpec = VOICE_PROVIDERS.find((p) => p.id === "gemini")!;
    let geminiSocket: FakeWebSocket | undefined;

    // Verify deterministic speech-like PCM16 cue shape: 100 ms silent lead-in + 600 ms voiced energy.
    const cueChunks = generateGeminiSpeechCueChunks();
    expect(cueChunks).toHaveLength(7);
    expect(cueChunks.every((c) => c.byteLength === 3_200)).toBe(true);
    expect(cueChunks[0]!.every((b) => b === 0)).toBe(true);
    const voicedBytesNonZero = cueChunks.slice(1).some((c) => c.some((b) => b !== 0));
    expect(voicedBytesNonZero).toBe(true);

    const wav = await synthesizeVoicePreviewViaGateway(
      { provider: "gemini", voice: "Zephyr", spec: geminiSpec },
      {
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      },
      {
        timeoutMs: 5_000,
        geminiSilenceIntervalMs: 8,
        connectWebSocket: (url, headers) => {
          geminiSocket = new FakeWebSocket(url, headers);
          queueMicrotask(() => {
            geminiSocket!.open();
            // Nothing besides setup should be sent before setupComplete.
            expect(geminiSocket!.sent).toHaveLength(1);
            geminiSocket!.emitJson({ setupComplete: {} });
            setTimeout(() => {
              geminiSocket!.emitJson({
                serverContent: {
                  modelTurn: {
                    parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcmChunk } }],
                  },
                  turnComplete: true,
                },
              });
            }, 105);
          });
          return geminiSocket as unknown as WebSocket;
        },
      },
    );

    expect(isValidWavBuffer(wav)).toBe(true);
    expect(VOICE_PREVIEW_DEFAULT_TIMEOUT_MS).toBe(20_000);
    expect(geminiSocket?.sent[0]).toMatchObject({
      setup: {
        model: "models/antigravity-voice",
        agentName: "Zephyr",
      },
    });
    const setupInstruction = (
      geminiSocket?.sent[0] as { setup?: { systemInstruction?: { parts?: Array<{ text?: string }> } } }
    )?.setup?.systemInstruction?.parts?.[0]?.text;
    expect(setupInstruction).toContain(voicePreviewSampleText("Zephyr"));
    expect(geminiSocket?.sent[1]).toMatchObject({
      clientContent: { turnComplete: true },
    });
    const audioFrames = (geminiSocket?.sent ?? []).filter(
      (msg) => (msg as { realtimeInput?: { mediaChunks?: unknown[] } }).realtimeInput?.mediaChunks !== undefined,
    ) as Array<{ realtimeInput: { mediaChunks: Array<{ mimeType: string; data: string }> } }>;
    expect(audioFrames.length).toBeGreaterThanOrEqual(GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64.length + 1);
    expect(audioFrames[0]).toEqual({
      realtimeInput: {
        mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64[0] }],
      },
    });
    // Non-silent speech-like cue chunks are sent before trailing silence frames.
    expect(audioFrames[1]!.realtimeInput.mediaChunks[0]!.data).toBe(GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64[1]);
    expect(audioFrames[1]!.realtimeInput.mediaChunks[0]!.data).not.toBe(GEMINI_PREVIEW_SILENCE_100MS_BASE64);
    expect(
      audioFrames[GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64.length]!.realtimeInput.mediaChunks[0]!.data,
    ).toBe(GEMINI_PREVIEW_SILENCE_100MS_BASE64);
  });

  test("Gemini settled guard prevents stray silence intervals when send throws during setupComplete", async () => {
    const geminiSpec = VOICE_PROVIDERS.find((p) => p.id === "gemini")!;
    let sendCalls = 0;

    await expect(
      synthesizeVoicePreviewViaGateway(
        { provider: "gemini", voice: "Zephyr", spec: geminiSpec },
        {
          proxyUrl: "https://gw.example.com/gateway",
          app: { name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
          token: INSTANCE_TOKEN,
        },
        {
          timeoutMs: 2_000,
          geminiSilenceIntervalMs: 10,
          connectWebSocket: (url, headers) => {
            const sock = new FakeWebSocket(url, headers);
            const origSend = sock.send.bind(sock);
            sock.send = (data: string) => {
              sendCalls += 1;
              if (sendCalls === 2) {
                throw new Error("socket write failed");
              }
              origSend(data);
            };
            queueMicrotask(() => {
              sock.open();
              sock.emitJson({ setupComplete: {} });
            });
            return sock as unknown as WebSocket;
          },
        },
      ),
    ).rejects.toThrow("socket write failed");

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sendCalls).toBe(2);
  });

  test("GET /api/voice/preview for Codex returns structured WebRTC mode when /settings/voices has no preview audio", async () => {
    const cacheDir = await makeTempCacheDir();
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-codex/instance-token" && init?.method === "POST") {
        return Response.json({ token: INSTANCE_TOKEN });
      }
      if (url === "https://gw.example.com/gateway/ais-voice-codex/settings/voices") {
        return Response.json({ voices: [{ id: "alloy" }] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      fetch: mockFetch,
      preview: { cacheDir },
    });

    const res = await app.request("/api/voice/preview?provider=codex&voice=alloy", {
      headers: authedHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string; provider: string; voice: string; offerUrl: string };
    expect(body).toMatchObject({
      mode: "webrtc",
      provider: "codex",
      voice: "alloy",
      offerUrl: "/api/voice/codex/offer",
    });
  });

  test("GET /api/voice/preview for Codex fetches and caches direct preview_url audio from /settings/voices when present", async () => {
    const cacheDir = await makeTempCacheDir();
    const sampleWav = encodePcm16Wav(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    let previewUrlFetches = 0;

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-codex", provider: "codex", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-codex/instance-token" && init?.method === "POST") {
        return Response.json({ token: INSTANCE_TOKEN });
      }
      if (url === "https://gw.example.com/gateway/ais-voice-codex/settings/voices") {
        return Response.json({
          voices: [{ id: "cedar", preview_url: "https://cdn.example.com/voices/cedar.wav" }],
        });
      }
      if (url === "https://cdn.example.com/voices/cedar.wav") {
        previewUrlFetches += 1;
        return new Response(sampleWav, { status: 200, headers: { "content-type": "audio/wav" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      fetch: mockFetch,
      preview: { cacheDir },
    });

    const res1 = await app.request("/api/voice/preview?provider=codex&voice=cedar", {
      headers: authedHeaders(),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toBe("audio/wav");
    expect(res1.headers.get("x-voice-preview-cache")).toBe("miss");
    expect(previewUrlFetches).toBe(1);

    const res2 = await app.request("/api/voice/preview?provider=codex&voice=cedar", {
      headers: authedHeaders(),
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-voice-preview-cache")).toBe("hit");
    expect(previewUrlFetches).toBe(1);
  });

  test("returns captured WAV on timeout if audio already streamed and includes stage when empty", async () => {
    const pcmChunk = Buffer.from(new Uint8Array([1, 2, 3, 4])).toString("base64");
    const geminiSpec = VOICE_PROVIDERS.find((p) => p.id === "gemini")!;

    const wav = await synthesizeVoicePreviewViaGateway(
      { provider: "gemini", voice: "Puck", spec: geminiSpec },
      {
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      },
      {
        timeoutMs: 50,
        geminiSilenceIntervalMs: 0,
        connectWebSocket: (url, headers) => {
          const sock = new FakeWebSocket(url, headers);
          queueMicrotask(() => {
            sock.open();
            sock.emitJson({ setupComplete: {} });
            sock.emitJson({
              serverContent: {
                modelTurn: {
                  parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: pcmChunk } }],
                },
              },
            });
          });
          return sock as unknown as WebSocket;
        },
      },
    );
    expect(isValidWavBuffer(wav)).toBe(true);

    await expect(
      synthesizeVoicePreviewViaGateway(
        { provider: "gemini", voice: "Puck", spec: geminiSpec },
        {
          proxyUrl: "https://gw.example.com/gateway",
          app: { name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
          token: INSTANCE_TOKEN,
        },
        {
          timeoutMs: 40,
          geminiSilenceIntervalMs: 0,
          connectWebSocket: (url, headers) => {
            const sock = new FakeWebSocket(url, headers);
            queueMicrotask(() => {
              sock.open();
              sock.emitJson({ setupComplete: {} });
            });
            return sock as unknown as WebSocket;
          },
        },
      ),
    ).rejects.toThrow(/timed out.*gemini, stage=awaiting-audio/);
  });

  test("fetchCodexSettingsVoicePreview rejects SSRF URLs and omits Authorization header on preview audio fetches", async () => {
    const rfc1918A = [10, 0, 0, 1].join(".");
    const rfc1918B = [192, 168, 1, 10].join(".");
    const linkLocalMeta = [169, 254, 169, 254].join(".");
    const ipv4MappedLoopback = `::${"ffff"}:${"7f00"}:1`;
    const blockedUrls = [
      `https://${rfc1918A}/voices/alloy.wav`,
      `https://${rfc1918B}/voices/alloy.wav`,
      `https://${linkLocalMeta}/latest/meta-data/`,
      `https://[${ipv4MappedLoopback}]/voices/alloy.wav`,
      "https://192.0.2.1/voices/alloy.wav",
      "https://[2001:db8::1]/voices/alloy.wav",
      "https://metadata/voices/alloy.wav",
      `https://metadata.example.${"internal"}/voices/alloy.wav`,
      `https://router.home.${"arpa"}/voices/alloy.wav`,
      `https://printer.${"local"}/voices/alloy.wav`,
      `https://svc.default.cluster.${"local"}/voices/alloy.wav`,
      "https://sub.localhost/voices/alloy.wav",
      "https://cdn.example.com:8443/voices/alloy.wav",
      "http://cdn.example.com/voices/alloy.wav",
      "https://user:pass@cdn.example.com/voices/alloy.wav",
    ];

    for (const badUrl of blockedUrls) {
      let audioFetchAttempted = false;
      const mockFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://gw.example.com/gateway/agents-codex/settings/voices") {
          return Response.json({ voices: [{ id: "alloy", preview_url: badUrl }] });
        }
        audioFetchAttempted = true;
        return new Response("should not be fetched", { status: 200, headers: { "content-type": "audio/wav" } });
      }) as typeof fetch;

      const result = await fetchCodexSettingsVoicePreview(
        "https://gw.example.com/gateway",
        "agents-codex",
        INSTANCE_TOKEN,
        "alloy",
        mockFetch,
      );
      expect(result).toBeUndefined();
      expect(audioFetchAttempted).toBe(false);
    }

    // Valid public HTTPS URL succeeds and must NOT receive the gateway Authorization header.
    const sampleWav = encodePcm16Wav(new Uint8Array([1, 2, 3, 4]));
    const captured = {
      metaAuth: null as string | null,
      audioHeaders: undefined as Headers | undefined,
    };
    const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://gw.example.com/gateway/agents-codex/settings/voices") {
        captured.metaAuth = new Headers(init?.headers).get("authorization");
        return Response.json({
          voices: [{ id: "alloy", preview_url: "https://cdn.example.com:443/voices/alloy.wav" }],
        });
      }
      if (url === "https://cdn.example.com/voices/alloy.wav") {
        captured.audioHeaders = new Headers(init?.headers);
        return new Response(sampleWav, {
          status: 200,
          headers: { "content-type": "audio/wav; charset=binary" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const okResult = await fetchCodexSettingsVoicePreview(
      "https://gw.example.com/gateway",
      "agents-codex",
      INSTANCE_TOKEN,
      "alloy",
      okFetch,
    );
    expect(okResult).toBeDefined();
    expect(okResult?.contentType).toBe("audio/wav");
    expect(okResult?.bytes).toEqual(sampleWav);
    expect(captured.metaAuth).toBe(`Bearer ${INSTANCE_TOKEN}`);
    expect(captured.audioHeaders?.get("authorization")).toBeNull();
  });

  test("fetchCodexSettingsVoicePreview rejects oversized (content-length and streamed) and non-audio responses", async () => {
    const TWO_MIB = 2 * 1024 * 1024;

    // 1. Oversized declared content-length is rejected before reading stream chunks.
    let pulledWhenContentLengthTooLarge = 0;
    let headerStreamCancelled = false;
    const oversizedHeaderFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/settings/voices")) {
        return Response.json({ voices: [{ id: "alloy", preview_url: "https://cdn.example.com/big.wav" }] });
      }
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulledWhenContentLengthTooLarge += 1;
            controller.enqueue(new Uint8Array(64));
          },
          cancel() {
            headerStreamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "content-length": String(TWO_MIB + 1),
        },
      });
    }) as typeof fetch;

    const resHeader = await fetchCodexSettingsVoicePreview(
      "https://gw.example.com/gateway",
      "agents-codex",
      INSTANCE_TOKEN,
      "alloy",
      oversizedHeaderFetch,
    );
    expect(resHeader).toBeUndefined();
    expect(pulledWhenContentLengthTooLarge).toBe(0);
    expect(headerStreamCancelled).toBe(true);

    // 2. Oversized streamed body without content-length cancels immediately on overflow.
    let streamedChunksPulled = 0;
    let streamCancelled = false;
    const chunkSize = 512 * 1024; // 512 KiB -> 5 chunks = 2.5 MiB > 2 MiB
    const oversizedStreamFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/settings/voices")) {
        return Response.json({ voices: [{ id: "alloy", preview_url: "https://cdn.example.com/stream.wav" }] });
      }
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          streamedChunksPulled += 1;
          if (streamedChunksPulled > 20) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(chunkSize));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      });
    }) as typeof fetch;

    const resStream = await fetchCodexSettingsVoicePreview(
      "https://gw.example.com/gateway",
      "agents-codex",
      INSTANCE_TOKEN,
      "alloy",
      oversizedStreamFetch,
    );
    expect(resStream).toBeUndefined();
    expect(streamCancelled).toBe(true);
    expect(streamedChunksPulled).toBeLessThanOrEqual(6);

    // 3. Non-audio or malformed content-type is rejected.
    for (const badType of ["text/html", "application/octet-stream", "audio/", "audio/wav extra"]) {
      const badTypeFetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/settings/voices")) {
          return Response.json({ voices: [{ id: "alloy", preview_url: "https://cdn.example.com/bad" }] });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": badType },
        });
      }) as typeof fetch;

      const resBadType = await fetchCodexSettingsVoicePreview(
        "https://gw.example.com/gateway",
        "agents-codex",
        INSTANCE_TOKEN,
        "alloy",
        badTypeFetch,
      );
      expect(resBadType).toBeUndefined();
    }
  });
});

describe("Gemini spoken PCM16 trigger cue", () => {
  function makeSinePcm16(sampleRate: number, durationMs: number, freqHz = 440, amplitude = 12_000): Uint8Array {
    const samples = Math.round((sampleRate * durationMs) / 1000);
    const buf = new Uint8Array(samples * 2);
    const view = new DataView(buf.buffer);
    for (let i = 0; i < samples; i++) {
      const value = Math.round(amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
      view.setInt16(i * 2, value, true);
    }
    return buf;
  }

  test("downsamples 24 kHz PCM16 WAV to 16 kHz mono PCM16 trigger chunks cleanly and caps duration", () => {
    // 250 ms at 24 kHz = 6,000 samples -> 4,000 samples (8,000 bytes) at 16 kHz -> 3 chunks of 3,200 bytes (last padded).
    const pcm24k = makeSinePcm16(24_000, 250, 440, 12_000);
    const wav24k = encodePcm16Wav(pcm24k, 24_000, 1);

    const pcm16k = extractGeminiTriggerPcm16FromWav(wav24k);
    expect(pcm16k).toBeDefined();
    expect(pcm16k!.byteLength).toBe(8_000);

    // Signal energy is preserved cleanly after downsampling.
    const view16k = new DataView(pcm16k!.buffer, pcm16k!.byteOffset, pcm16k!.byteLength);
    let peak = 0;
    for (let i = 0; i < pcm16k!.byteLength / 2; i++) {
      peak = Math.max(peak, Math.abs(view16k.getInt16(i * 2, true)));
    }
    expect(peak).toBeGreaterThan(8_000);
    expect(peak).toBeLessThanOrEqual(12_500);

    // Chunking produces exact 100 ms (3,200-byte) frames with zero-padded tail on the partial final chunk.
    const chunks = chunkPcm16ForGeminiTrigger(pcm16k!);
    expect(chunks).toHaveLength(3);
    const decoded = chunks.map((b64) => new Uint8Array(Buffer.from(b64, "base64")));
    expect(decoded.every((c) => c.byteLength === GEMINI_PREVIEW_TRIGGER_CHUNK_BYTES)).toBe(true);
    expect(decoded[0]).toEqual(new Uint8Array(pcm16k!.subarray(0, 3_200)));
    expect(decoded[1]).toEqual(new Uint8Array(pcm16k!.subarray(3_200, 6_400)));
    expect(decoded[2]!.subarray(0, 1_600)).toEqual(new Uint8Array(pcm16k!.subarray(6_400, 8_000)));
    expect(decoded[2]!.subarray(1_600).every((b) => b === 0)).toBe(true);

    // Clips longer than 2.5 s are capped cleanly to 80,000 bytes (25 chunks of 3,200 bytes).
    const longWav24k = encodePcm16Wav(makeSinePcm16(24_000, 4_000, 300, 10_000), 24_000, 1);
    const capped = extractGeminiTriggerPcm16FromWav(longWav24k);
    expect(capped).toBeDefined();
    expect(capped!.byteLength).toBe(GEMINI_PREVIEW_TRIGGER_MAX_BYTES);
    expect(chunkPcm16ForGeminiTrigger(capped!)).toHaveLength(25);

    // Invalid WAVs and invalid rates are rejected cleanly.
    expect(extractGeminiTriggerPcm16FromWav(new Uint8Array(16))).toBeUndefined();
    expect(downsamplePcm16To16k(pcm24k, 0, 1).byteLength).toBe(0);
  });

  test("synthesizes spoken trigger once via Grok, caches _gemini-trigger-16k.pcm, and reuses it across Gemini voices", async () => {
    const cacheDir = await makeTempCacheDir();
    const geminiSpec = VOICE_PROVIDERS.find((p) => p.id === "gemini")!;
    const grokSpokenPcm24k = makeSinePcm16(24_000, 300, 500, 14_000); // 300 ms -> 300 ms at 16 kHz = 9,600 bytes (3 chunks)
    const grokSpokenB64 = Buffer.from(grokSpokenPcm24k).toString("base64");
    const geminiReplyPcmB64 = Buffer.from(new Uint8Array([42, 43, 44, 45])).toString("base64");

    const expectedPcm16k = downsamplePcm16To16k(grokSpokenPcm24k, 24_000, 1);
    const expectedTriggerChunks = chunkPcm16ForGeminiTrigger(expectedPcm16k);
    expect(expectedTriggerChunks).toHaveLength(3);

    let grokGatewayResolves = 0;
    let grokWsConnects = 0;
    const grokSockets: FakeWebSocket[] = [];
    const geminiSockets: FakeWebSocket[] = [];

    const makeService = () =>
      createVoicePreviewService({
        cacheDir,
        timeoutMs: 5_000,
        geminiSilenceIntervalMs: 6,
        resolveGateway: async (provider) => {
          if (provider === "grok") {
            grokGatewayResolves += 1;
            return {
              proxyUrl: "https://gw.example.com/gateway",
              app: { name: "agents-grok", provider: "grok", target: { kind: "pool" }, state: "active" },
              token: INSTANCE_TOKEN,
            };
          }
          return {
            proxyUrl: "https://gw.example.com/gateway",
            app: { name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
            token: INSTANCE_TOKEN,
          };
        },
        connectWebSocket: (url, headers) => {
          const sock = new FakeWebSocket(url, headers);
          if (url.includes("/xai/v1/realtime")) {
            grokWsConnects += 1;
            grokSockets.push(sock);
            queueMicrotask(() => {
              sock.open();
              sock.emitJson({ type: "response.output_audio.delta", delta: grokSpokenB64 });
              sock.emitJson({ type: "response.done", response: { status: "completed" } });
            });
          } else {
            geminiSockets.push(sock);
            queueMicrotask(() => {
              sock.open();
              sock.emitJson({ setupComplete: {} });
              setTimeout(() => {
                sock.emitJson({
                  serverContent: {
                    modelTurn: {
                      parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: geminiReplyPcmB64 } }],
                    },
                    turnComplete: true,
                  },
                });
              }, 45);
            });
          }
          return sock as unknown as WebSocket;
        },
      });

    const service1 = makeService();
    const zephyr = await service1.getPreview({ provider: "gemini", voice: "Zephyr", spec: geminiSpec });
    expect(isValidWavBuffer(zephyr.wav)).toBe(true);
    expect(grokGatewayResolves).toBe(1);
    expect(grokWsConnects).toBe(1);

    // Grok was asked to speak the short English trigger text.
    const grokPromptMsg = grokSockets[0]!.sent[1] as {
      item?: { content?: Array<{ text?: string }> };
    };
    expect(grokPromptMsg.item?.content?.[0]?.text).toContain(GEMINI_PREVIEW_TRIGGER_TEXT);

    // Trigger PCM file is cached on disk at <cacheDir>/_gemini-trigger-16k.pcm.
    const cachedPcm = new Uint8Array(await readFile(join(cacheDir, GEMINI_PREVIEW_TRIGGER_CACHE_FILE)));
    expect(cachedPcm).toEqual(new Uint8Array(expectedPcm16k));

    // Gemini StreamVoice received the exact downsampled 16 kHz spoken chunks followed by silence.
    const zephyrAudioFrames = geminiSockets[0]!.sent.filter(
      (msg) => (msg as { realtimeInput?: { mediaChunks?: unknown[] } }).realtimeInput?.mediaChunks !== undefined,
    ) as Array<{ realtimeInput: { mediaChunks: Array<{ mimeType: string; data: string }> } }>;
    expect(zephyrAudioFrames.length).toBeGreaterThanOrEqual(expectedTriggerChunks.length + 1);
    for (let i = 0; i < expectedTriggerChunks.length; i++) {
      expect(zephyrAudioFrames[i]!.realtimeInput.mediaChunks[0]).toEqual({
        mimeType: "audio/pcm;rate=16000",
        data: expectedTriggerChunks[i],
      });
    }
    expect(zephyrAudioFrames[expectedTriggerChunks.length]!.realtimeInput.mediaChunks[0]!.data).toBe(
      GEMINI_PREVIEW_SILENCE_100MS_BASE64,
    );

    // Second Gemini voice on a fresh service instance reuses _gemini-trigger-16k.pcm with zero extra Grok calls.
    const service2 = makeService();
    const aoede = await service2.getPreview({ provider: "gemini", voice: "Aoede", spec: geminiSpec });
    expect(isValidWavBuffer(aoede.wav)).toBe(true);
    expect(grokGatewayResolves).toBe(1);
    expect(grokWsConnects).toBe(1);

    const aoedeAudioFrames = geminiSockets[1]!.sent.filter(
      (msg) => (msg as { realtimeInput?: { mediaChunks?: unknown[] } }).realtimeInput?.mediaChunks !== undefined,
    ) as Array<{ realtimeInput: { mediaChunks: Array<{ mimeType: string; data: string }> } }>;
    expect(aoedeAudioFrames.length).toBeGreaterThanOrEqual(expectedTriggerChunks.length + 1);
    expect(aoedeAudioFrames[0]!.realtimeInput.mediaChunks[0]!.data).toBe(expectedTriggerChunks[0]);
    expect(aoedeAudioFrames[expectedTriggerChunks.length]!.realtimeInput.mediaChunks[0]!.data).toBe(
      GEMINI_PREVIEW_SILENCE_100MS_BASE64,
    );
  });

  test("falls back gracefully to synthetic speech cue when Grok gateway is unavailable", async () => {
    const cacheDir = await makeTempCacheDir();
    const geminiSpec = VOICE_PROVIDERS.find((p) => p.id === "gemini")!;
    const geminiReplyPcmB64 = Buffer.from(new Uint8Array([11, 22, 33, 44])).toString("base64");
    let geminiSocket: FakeWebSocket | undefined;

    const service = createVoicePreviewService({
      cacheDir,
      timeoutMs: 5_000,
      geminiSilenceIntervalMs: 6,
      resolveGateway: async (provider) => {
        if (provider === "grok") {
          throw new Error('no active gateway app found for provider "grok"');
        }
        return {
          proxyUrl: "https://gw.example.com/gateway",
          app: { name: "agents-gemini", provider: "gemini", target: { kind: "pool" }, state: "active" },
          token: INSTANCE_TOKEN,
        };
      },
      connectWebSocket: (url, headers) => {
        geminiSocket = new FakeWebSocket(url, headers);
        queueMicrotask(() => {
          geminiSocket!.open();
          geminiSocket!.emitJson({ setupComplete: {} });
          setTimeout(() => {
            geminiSocket!.emitJson({
              serverContent: {
                modelTurn: {
                  parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: geminiReplyPcmB64 } }],
                },
                turnComplete: true,
              },
            });
          }, 70);
        });
        return geminiSocket as unknown as WebSocket;
      },
    });

    const result = await service.getPreview({ provider: "gemini", voice: "Puck", spec: geminiSpec });
    expect(isValidWavBuffer(result.wav)).toBe(true);

    // No broken trigger file was written when Grok was unavailable.
    await expect(stat(join(cacheDir, GEMINI_PREVIEW_TRIGGER_CACHE_FILE))).rejects.toThrow();

    // Gemini StreamVoice fell back cleanly to the synthetic speech cue chunks followed by silence.
    const audioFrames = (geminiSocket?.sent ?? []).filter(
      (msg) => (msg as { realtimeInput?: { mediaChunks?: unknown[] } }).realtimeInput?.mediaChunks !== undefined,
    ) as Array<{ realtimeInput: { mediaChunks: Array<{ mimeType: string; data: string }> } }>;
    expect(audioFrames.length).toBeGreaterThanOrEqual(GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64.length + 1);
    expect(audioFrames[0]!.realtimeInput.mediaChunks[0]!.data).toBe(GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64[0]);
    expect(audioFrames[1]!.realtimeInput.mediaChunks[0]!.data).toBe(GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64[1]);
    expect(audioFrames[GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64.length]!.realtimeInput.mediaChunks[0]!.data).toBe(
      GEMINI_PREVIEW_SILENCE_100MS_BASE64,
    );
  });
});

describe("PersonaPlex voice preview synthesis", () => {
  test("handles 0x03 status -> 0x00 ready -> 0x01 PCM16 audio -> valid 24 kHz WAV and caches on disk", async () => {
    const cacheDir = await makeTempCacheDir();
    const personaplexSpec = VOICE_PROVIDERS.find((p) => p.id === "personaplex")!;
    const sockets: FakeWebSocket[] = [];

    // Build a 1.0 s 24 kHz mono PCM16 tone frame prefixed with 0x01 (48,000 PCM bytes -> 3 frames = 3.0 s target).
    const oneSecSamples = 24_000;
    const toneFrame = new Uint8Array(1 + oneSecSamples * 2);
    toneFrame[0] = 0x01;
    const toneView = new DataView(toneFrame.buffer);
    for (let i = 0; i < oneSecSamples; i++) {
      const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / 24_000) * 8_000);
      toneView.setInt16(1 + i * 2, sample, true);
    }

    const statusPayload = new TextEncoder().encode(JSON.stringify({ status: "starting", message: "Scaling GPU worker" }));
    const statusFrame = new Uint8Array(1 + statusPayload.byteLength);
    statusFrame[0] = 0x03;
    statusFrame.set(statusPayload, 1);

    const readyFrame = new Uint8Array([0x00]);

    let gatewayResolves = 0;
    const service = createVoicePreviewService({
      cacheDir,
      timeoutMs: 5_000,
      resolveGateway: async (provider) => {
        expect(provider).toBe("personaplex");
        gatewayResolves += 1;
        return {
          proxyUrl: "https://gw.example.com/gateway",
          app: { name: "ais-voice-personaplex", provider: "personaplex", target: { kind: "pool" }, state: "active" },
          token: INSTANCE_TOKEN,
        };
      },
      connectWebSocket: (url, headers, protocols) => {
        const ws = new FakeWebSocket(url, headers, protocols ?? []);
        sockets.push(ws);
        queueMicrotask(() => {
          ws.open();
          // Emit 0x03 status while worker scales up, then 0x00 ready handshake, then 3x 1s 0x01 PCM16 frames.
          ws.emitBinary(statusFrame);
          setTimeout(() => {
            ws.emitBinary(readyFrame);
            setTimeout(() => {
              ws.emitBinary(toneFrame);
              ws.emitBinary(toneFrame);
              ws.emitBinary(toneFrame);
            }, 10);
          }, 10);
        });
        return ws as unknown as WebSocket;
      },
    });

    const first = await service.getPreview({ provider: "personaplex", voice: "NATF2", spec: personaplexSpec });
    expect(first.cached).toBe(false);
    expect(isValidWavBuffer(first.wav)).toBe(true);
    expect(gatewayResolves).toBe(1);
    expect(sockets).toHaveLength(1);

    const parsedUrl = new URL(sockets[0]!.url);
    expect(parsedUrl.origin).toBe("wss://gw.example.com");
    expect(parsedUrl.pathname).toBe("/gateway/ais-voice-personaplex/personaplex/api/chat");
    expect(parsedUrl.searchParams.get("voice_prompt")).toBe("NATF2.pt");
    expect(parsedUrl.searchParams.get("format")).toBe("pcm16");
    expect(parsedUrl.searchParams.get("text_prompt")).toContain("NATF2");
    expect(sockets[0]!.protocols).toEqual([`personaplex-client-secret.${INSTANCE_TOKEN}`]);
    // Trigger 0x01 frame was sent after 0x00 ready handshake.
    expect(sockets[0]!.sentBinary.length).toBeGreaterThanOrEqual(1);
    expect(sockets[0]!.sentBinary[0]![0]).toBe(0x01);
    expect(sockets[0]!.closedWith?.code).toBe(1000);

    // Verify WAV header: 24 kHz, mono, 16-bit PCM, 3 seconds of audio (144,000 bytes).
    const wavView = new DataView(first.wav.buffer, first.wav.byteOffset, first.wav.byteLength);
    expect(wavView.getUint16(22, true)).toBe(1);
    expect(wavView.getUint32(24, true)).toBe(24_000);
    expect(wavView.getUint16(34, true)).toBe(16);
    expect(wavView.getUint32(40, true)).toBe(oneSecSamples * 2 * 3);

    // Repeat preview hits disk cache without opening another WebSocket.
    const second = await service.getPreview({ provider: "personaplex", voice: "NATF2", spec: personaplexSpec });
    expect(second.cached).toBe(true);
    expect(second.wav).toEqual(first.wav);
    expect(gatewayResolves).toBe(1);
    expect(sockets).toHaveLength(1);

    const diskBytes = new Uint8Array(await readFile(service.cacheFilePath("personaplex", "NATF2")));
    expect(Buffer.from(diskBytes).equals(Buffer.from(first.wav))).toBe(true);
  });
});

describe("Claude TTS voice preview synthesis", () => {
  test("streams text_chunk + close_stream, collects PCM16 binary frames, builds 16 kHz WAV on SpeechComplete, and caches on disk", async () => {
    const cacheDir = await makeTempCacheDir();
    const claudeSpec = VOICE_PROVIDERS.find((p) => p.id === "claude")!;
    const sockets: FakeWebSocket[] = [];

    const chunk1 = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    const chunk2 = new Uint8Array([0x10, 0x20, 0x30, 0x40]);

    let gatewayResolves = 0;
    const service = createVoicePreviewService({
      cacheDir,
      timeoutMs: 5_000,
      resolveGateway: async (provider) => {
        expect(provider).toBe("claude");
        gatewayResolves += 1;
        return {
          proxyUrl: "https://gw.example.com/gateway",
          app: { name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
          token: INSTANCE_TOKEN,
        };
      },
      connectWebSocket: (url, headers, protocols) => {
        const ws = new FakeWebSocket(url, headers, protocols ?? []);
        sockets.push(ws);
        queueMicrotask(() => {
          ws.open();
          ws.emitBinary(chunk1);
          ws.emitBinary(chunk2);
          ws.emitJson({ type: "SpeechComplete" });
        });
        return ws as unknown as WebSocket;
      },
    });

    const first = await service.getPreview({ provider: "claude", voice: "buttery", spec: claudeSpec });
    expect(first.cached).toBe(false);
    expect(isValidWavBuffer(first.wav)).toBe(true);
    expect(gatewayResolves).toBe(1);
    expect(sockets).toHaveLength(1);

    const parsedUrl = new URL(sockets[0]!.url);
    expect(parsedUrl.origin).toBe("wss://gw.example.com");
    expect(parsedUrl.pathname).toBe("/gateway/ais-voice-claude/api/ws/text_to_speech/text_stream");
    expect(parsedUrl.searchParams.get("output_format")).toBe("pcm_16000");
    expect(parsedUrl.searchParams.get("voice")).toBe("buttery");
    expect(sockets[0]!.headers).toEqual({ authorization: `Bearer ${INSTANCE_TOKEN}` });

    expect(sockets[0]!.sent).toEqual([
      { type: "text_chunk", text: voicePreviewSampleText("buttery") },
      { type: "close_stream" },
    ]);
    expect(sockets[0]!.closedWith?.code).toBe(1000);

    // Verify WAV header: 16 kHz, mono, 16-bit PCM, exact payload bytes.
    const wavView = new DataView(first.wav.buffer, first.wav.byteOffset, first.wav.byteLength);
    expect(wavView.getUint16(22, true)).toBe(1);
    expect(wavView.getUint32(24, true)).toBe(16_000);
    expect(wavView.getUint16(34, true)).toBe(16);
    expect(wavView.getUint32(40, true)).toBe(chunk1.byteLength + chunk2.byteLength);
    expect(Array.from(first.wav.subarray(VOICE_PREVIEW_HEADER_BYTES))).toEqual([
      ...chunk1,
      ...chunk2,
    ]);

    // Repeat preview hits disk cache without opening another WebSocket.
    const second = await service.getPreview({ provider: "claude", voice: "buttery", spec: claudeSpec });
    expect(second.cached).toBe(true);
    expect(second.wav).toEqual(first.wav);
    expect(gatewayResolves).toBe(1);
    expect(sockets).toHaveLength(1);

    const diskBytes = new Uint8Array(await readFile(service.cacheFilePath("claude", "buttery")));
    expect(Buffer.from(diskBytes).equals(Buffer.from(first.wav))).toBe(true);
  });

  test("fails cleanly with 502 on SpeechError and does not cache", async () => {
    const cacheDir = await makeTempCacheDir();
    const claudeSpec = VOICE_PROVIDERS.find((p) => p.id === "claude")!;
    const sockets: FakeWebSocket[] = [];

    const service = createVoicePreviewService({
      cacheDir,
      timeoutMs: 5_000,
      resolveGateway: async () => ({
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      }),
      connectWebSocket: (url, headers, protocols) => {
        const ws = new FakeWebSocket(url, headers, protocols ?? []);
        sockets.push(ws);
        queueMicrotask(() => {
          ws.open();
          ws.emitJson({ type: "SpeechError", error_code: "voice_not_found", message: "Unsupported voice" });
        });
        return ws as unknown as WebSocket;
      },
    });

    await expect(service.getPreview({ provider: "claude", voice: "airy", spec: claudeSpec })).rejects.toMatchObject({
      status: 502,
      message: "voice_not_found: Unsupported voice",
    });
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.closedWith?.code).toBe(1000);
    expect(await service.readCachedPreview("claude", "airy")).toBeUndefined();
  });

  test("fails with 502 when SpeechComplete arrives with no audio", async () => {
    const cacheDir = await makeTempCacheDir();
    const claudeSpec = VOICE_PROVIDERS.find((p) => p.id === "claude")!;

    const service = createVoicePreviewService({
      cacheDir,
      timeoutMs: 5_000,
      resolveGateway: async () => ({
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      }),
      connectWebSocket: (url, headers, protocols) => {
        const ws = new FakeWebSocket(url, headers, protocols ?? []);
        queueMicrotask(() => {
          ws.open();
          ws.emitJson({ type: "SpeechComplete" });
        });
        return ws as unknown as WebSocket;
      },
    });

    await expect(service.getPreview({ provider: "claude", voice: "mellow", spec: claudeSpec })).rejects.toMatchObject({
      status: 502,
      message: "claude voice preview returned no audio",
    });
  });

  test("resolves WAV on clean close when PCM16 audio was already received", async () => {
    const cacheDir = await makeTempCacheDir();
    const claudeSpec = VOICE_PROVIDERS.find((p) => p.id === "claude")!;
    const pcm = new Uint8Array([0x22, 0x33, 0x44, 0x55]);

    const service = createVoicePreviewService({
      cacheDir,
      timeoutMs: 5_000,
      resolveGateway: async () => ({
        proxyUrl: "https://gw.example.com/gateway",
        app: { name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" },
        token: INSTANCE_TOKEN,
      }),
      connectWebSocket: (url, headers, protocols) => {
        const ws = new FakeWebSocket(url, headers, protocols ?? []);
        queueMicrotask(() => {
          ws.open();
          ws.emitBinary(pcm);
          ws.close(1000, "stream ended");
        });
        return ws as unknown as WebSocket;
      },
    });

    const result = await service.getPreview({ provider: "claude", voice: "glassy", spec: claudeSpec });
    expect(result.cached).toBe(false);
    expect(isValidWavBuffer(result.wav)).toBe(true);
    expect(Array.from(result.wav.subarray(VOICE_PREVIEW_HEADER_BYTES))).toEqual([...pcm]);
  });

  test("GET /api/voice/preview serves audio/wav for Claude with cache miss then hit", async () => {
    const cacheDir = await makeTempCacheDir();
    let wsConnects = 0;
    const pcm = new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://admin.example.com/apps") {
        return Response.json({
          apps: [{ name: "ais-voice-claude", provider: "claude", target: { kind: "pool" }, state: "active" }],
        });
      }
      if (url === "https://admin.example.com/apps/ais-voice-claude/instance-token" && init?.method === "POST") {
        return Response.json({ token: INSTANCE_TOKEN, expiresAt: "2026-12-17T12:00:00.000Z" });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const app = makeApp({
      adminConfig: async () => ({ url: "https://admin.example.com", token: ADMIN_TOKEN }),
      proxyUrl: async () => "https://gw.example.com/gateway",
      fetch: mockFetch,
      preview: {
        cacheDir,
        connectWebSocket: (url, headers, protocols) => {
          wsConnects += 1;
          const ws = new FakeWebSocket(url, headers, protocols ?? []);
          queueMicrotask(() => {
            ws.open();
            ws.emitBinary(pcm);
            ws.emitJson({ type: "SpeechComplete" });
          });
          return ws as unknown as WebSocket;
        },
      },
    });

    const res1 = await app.request("/api/voice/preview?provider=claude&voice=rounded", { headers: authedHeaders() });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toBe("audio/wav");
    expect(res1.headers.get("x-voice-preview-cache")).toBe("miss");
    const wav1 = new Uint8Array(await res1.arrayBuffer());
    expect(isValidWavBuffer(wav1)).toBe(true);
    expect(wsConnects).toBe(1);

    const res2 = await app.request("/api/voice/preview?provider=claude&voice=rounded", { headers: authedHeaders() });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("content-type")).toBe("audio/wav");
    expect(res2.headers.get("x-voice-preview-cache")).toBe("hit");
    expect(wsConnects).toBe(1);
  });
});
