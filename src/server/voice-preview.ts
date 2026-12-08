import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { aisVoicePreviewsCacheDir } from "../shared/ais-home.ts";
import { HttpError } from "./types.ts";
import type { VoiceAppSummary, VoiceProviderId, VoiceProviderSpec } from "./voice.ts";

export const VOICE_PREVIEW_SAMPLE_RATE = 24_000;
export const VOICE_PREVIEW_CHANNELS = 1;
export const VOICE_PREVIEW_BITS_PER_SAMPLE = 16;
export const VOICE_PREVIEW_HEADER_BYTES = 44;
export const VOICE_PREVIEW_DEFAULT_TIMEOUT_MS = 20_000;
export const GEMINI_PREVIEW_SILENCE_INTERVAL_MS = 200;
/** 100 ms of 16 kHz PCM16 silence (1600 samples = 3200 zero bytes) to keep StreamVoice audio-clocked turns advancing. */
export const GEMINI_PREVIEW_SILENCE_100MS_BASE64 = Buffer.from(new Uint8Array(3_200)).toString("base64");
const MAX_PREVIEW_PCM_BYTES = 4 * 1024 * 1024;

type PreviewStage = "connecting" | "awaiting-setup-complete" | "awaiting-audio" | "streaming-audio";

interface VoicePreviewAttempt {
  url: string;
  headers: Record<string, string>;
  protocols?: string[];
  codexWire?: "ga" | "beta-v1";
}

const PREVIEW_SYSTEM_INSTRUCTION =
  "You are recording a short voice sample. Say the requested sentence naturally, verbatim, and nothing else.";

export interface VoicePreviewSynthesizeRequest {
  provider: VoiceProviderId;
  voice: string;
  spec: VoiceProviderSpec;
  identity?: string;
}

export interface VoicePreviewGatewayContext {
  proxyUrl: string;
  app: VoiceAppSummary;
  token: string;
}

export type ConnectPreviewWebSocket = (
  url: string,
  headers: Record<string, string>,
  protocols?: string[],
) => WebSocket;

export interface VoicePreviewServiceDeps {
  cacheDir?: string;
  timeoutMs?: number;
  connectWebSocket?: ConnectPreviewWebSocket;
  resolveGateway: (provider: VoiceProviderId, identity?: string) => Promise<VoicePreviewGatewayContext>;
  synthesize?: (req: VoicePreviewSynthesizeRequest) => Promise<Uint8Array>;
}

export interface VoicePreviewResult {
  wav: Uint8Array;
  cached: boolean;
}

/** Returns the spoken preview sentence for a voice name. */
export function voicePreviewSampleText(voice: string): string {
  const trimmed = voice.trim();
  const displayName = trimmed.length > 0 ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : trimmed;
  return `Hi, I'm ${displayName}. This is how I sound in your voice room.`;
}

/** Wraps raw 16-bit signed little-endian PCM bytes in a standard 44-byte RIFF/WAVE header. */
export function encodePcm16Wav(
  pcm: Uint8Array,
  sampleRate = VOICE_PREVIEW_SAMPLE_RATE,
  channels = VOICE_PREVIEW_CHANNELS,
): Uint8Array {
  const bitsPerSample = VOICE_PREVIEW_BITS_PER_SAMPLE;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataLength = pcm.byteLength;
  const wav = new Uint8Array(VOICE_PREVIEW_HEADER_BYTES + dataLength);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

  // "RIFF"
  wav[0] = 0x52;
  wav[1] = 0x49;
  wav[2] = 0x46;
  wav[3] = 0x46;
  view.setUint32(4, 36 + dataLength, true);
  // "WAVE"
  wav[8] = 0x57;
  wav[9] = 0x41;
  wav[10] = 0x56;
  wav[11] = 0x45;
  // "fmt "
  wav[12] = 0x66;
  wav[13] = 0x6d;
  wav[14] = 0x74;
  wav[15] = 0x20;
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  // "data"
  wav[36] = 0x64;
  wav[37] = 0x61;
  wav[38] = 0x74;
  wav[39] = 0x61;
  view.setUint32(40, dataLength, true);

  wav.set(pcm, VOICE_PREVIEW_HEADER_BYTES);
  return wav;
}

/** Validates that a buffer starts with a RIFF/WAVE header and contains non-empty audio data. */
export function isValidWavBuffer(buf: Uint8Array): boolean {
  return (
    buf.byteLength > VOICE_PREVIEW_HEADER_BYTES &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x41 &&
    buf[10] === 0x56 &&
    buf[11] === 0x45
  );
}

function toWebSocketBase(httpUrl: string): string {
  const clean = httpUrl.replace(/\/+$/, "");
  if (clean.startsWith("https://")) return `wss://${clean.slice("https://".length)}`;
  if (clean.startsWith("http://")) return `ws://${clean.slice("http://".length)}`;
  return clean;
}

function defaultConnectWebSocket(
  url: string,
  headers: Record<string, string>,
  protocols?: string[],
): WebSocket {
  const init = {
    headers,
    ...(protocols && protocols.length > 0 ? { protocols } : {}),
  } as unknown as string[];
  return new WebSocket(url, init as never);
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function decodeBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

async function decodeWsMessageText(data: unknown): Promise<string | undefined> {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return await data.text();
  }
  return undefined;
}

function parsePcmSampleRate(mimeType: string | undefined): number {
  if (!mimeType) return VOICE_PREVIEW_SAMPLE_RATE;
  const match = /rate=(\d+)/i.exec(mimeType);
  if (!match) return VOICE_PREVIEW_SAMPLE_RATE;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 8_000 && parsed <= 96_000 ? parsed : VOICE_PREVIEW_SAMPLE_RATE;
}

function extractErrorMessage(payload: Record<string, unknown>, fallback: string): string {
  const err = payload.error;
  if (typeof err === "string" && err.trim()) return err.trim().slice(0, 240);
  if (err && typeof err === "object") {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim().slice(0, 240);
  }
  return fallback;
}

function extractWsErrorDetail(event: Event): string | undefined {
  const e = event as { message?: unknown; error?: { message?: unknown } };
  const raw =
    typeof e.message === "string" && e.message.trim()
      ? e.message.trim()
      : typeof e.error?.message === "string" && e.error.message.trim()
        ? e.error.message.trim()
        : undefined;
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/((?:wss?|https?):\/\/[^\s'"?]+)\?[^\s'"]*/gi, "$1")
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/\baisg_[\w.-]+/gi, "<token>")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, 180) : undefined;
}

function buildPreviewAttempts(
  req: VoicePreviewSynthesizeRequest,
  gateway: VoicePreviewGatewayContext,
): VoicePreviewAttempt[] {
  const wsBase = toWebSocketBase(gateway.proxyUrl);
  const appSegment = encodeURIComponent(gateway.app.name);
  const authHeader = { authorization: `Bearer ${gateway.token}` };

  if (req.provider === "codex") {
    const modelQuery = `model=${encodeURIComponent(req.spec.defaultModel)}`;
    return [
      {
        // ChatGPT Codex backend strips /v1 (matching POST /backend-api/codex/realtime/calls).
        url: `${wsBase}/${appSegment}/realtime?${modelQuery}`,
        headers: authHeader,
        codexWire: "ga",
      },
      {
        url: `${wsBase}/${appSegment}/realtime?${modelQuery}`,
        headers: { ...authHeader, "openai-beta": "realtime=v1" },
        codexWire: "beta-v1",
      },
      {
        url: `${wsBase}/${appSegment}/v1/realtime?${modelQuery}`,
        headers: { ...authHeader, "openai-beta": "realtime=v1" },
        codexWire: "beta-v1",
      },
    ];
  }
  if (req.provider === "grok") {
    return [{ url: `${wsBase}/${appSegment}/xai/v1/realtime`, headers: authHeader }];
  }
  return [{ url: `${wsBase}/${appSegment}/v1beta/live`, headers: authHeader }];
}

interface SingleAttemptOutcome {
  wav?: Uint8Array;
  error?: Error;
  retryableHandshake?: boolean;
}

function runPreviewAttempt(
  req: VoicePreviewSynthesizeRequest,
  attempt: VoicePreviewAttempt,
  sampleText: string,
  connectWs: ConnectPreviewWebSocket,
  timeoutMs: number,
  geminiSilenceIntervalMs: number,
): Promise<SingleAttemptOutcome> {
  return new Promise<SingleAttemptOutcome>((resolve) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let sampleRate = VOICE_PREVIEW_SAMPLE_RATE;
    let settled = false;
    let opened = false;
    let turnSent = false;
    let stage: PreviewStage = "connecting";
    let silenceTimer: ReturnType<typeof setInterval> | undefined;
    let ws: WebSocket;

    const stopSilencePulses = () => {
      if (silenceTimer !== undefined) {
        clearInterval(silenceTimer);
        silenceTimer = undefined;
      }
    };

    const cleanup = (closeReason?: string) => {
      clearTimeout(timer);
      stopSilencePulses();
      if (ws) {
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, closeReason ?? "done");
          }
        } catch {
          // Ignore close errors during teardown.
        }
      }
    };

    const fail = (err: Error, retryableHandshake = false) => {
      if (settled) return;
      settled = true;
      cleanup("error");
      resolve({ error: err, retryableHandshake });
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup("done");
      if (chunks.length === 0 || totalBytes === 0) {
        resolve({ error: new HttpError(502, `voice preview produced no audio for ${req.provider} ${req.voice}`) });
        return;
      }
      resolve({ wav: encodePcm16Wav(concatUint8Arrays(chunks), sampleRate, VOICE_PREVIEW_CHANNELS) });
    };

    const timer = setTimeout(() => {
      if (totalBytes > 0) {
        finish();
        return;
      }
      fail(new HttpError(504, `voice preview timed out after ${Math.round(timeoutMs / 1000)}s (${req.provider}, stage=${stage})`));
    }, timeoutMs);

    try {
      ws = connectWs(attempt.url, attempt.headers, attempt.protocols);
    } catch (err) {
      fail(new HttpError(502, err instanceof Error ? err.message : "failed to open voice preview socket"), true);
      return;
    }

    const sendJson = (payload: unknown) => {
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        fail(new HttpError(502, err instanceof Error ? err.message : "failed to send voice preview frame"));
      }
    };

    const startGeminiSilencePulses = () => {
      if (geminiSilenceIntervalMs <= 0 || silenceTimer !== undefined) return;
      silenceTimer = setInterval(() => {
        if (settled || totalBytes > 0 || ws.readyState !== WebSocket.OPEN) {
          stopSilencePulses();
          return;
        }
        sendJson({
          realtimeInput: {
            mediaChunks: [
              {
                mimeType: "audio/pcm;rate=16000",
                data: GEMINI_PREVIEW_SILENCE_100MS_BASE64,
              },
            ],
          },
        });
      }, geminiSilenceIntervalMs);
    };

    const appendPcm = (b64: string) => {
      const bytes = decodeBase64(b64);
      if (bytes.byteLength === 0) return;
      stage = "streaming-audio";
      stopSilencePulses();
      if (totalBytes + bytes.byteLength > MAX_PREVIEW_PCM_BYTES) {
        finish();
        return;
      }
      chunks.push(bytes);
      totalBytes += bytes.byteLength;
    };

    ws.addEventListener("open", () => {
      if (settled) return;
      opened = true;
      if (req.provider === "gemini") {
        stage = "awaiting-setup-complete";
        sendJson({
          setup: {
            model: req.spec.defaultModel,
            agentName: req.voice,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: req.voice },
                },
              },
            },
            systemInstruction: {
              parts: [{ text: PREVIEW_SYSTEM_INSTRUCTION }],
            },
          },
        });
        return;
      }

      stage = "awaiting-audio";
      if (req.provider === "codex") {
        if (attempt.codexWire === "beta-v1") {
          sendJson({
            type: "session.update",
            session: {
              voice: req.voice,
              modalities: ["audio", "text"],
              instructions: PREVIEW_SYSTEM_INSTRUCTION,
              input_audio_format: "pcm16",
              output_audio_format: "pcm16",
              turn_detection: null,
            },
          });
        } else {
          sendJson({
            type: "session.update",
            session: {
              type: "realtime",
              instructions: PREVIEW_SYSTEM_INSTRUCTION,
              audio: {
                input: { turn_detection: null },
                output: {
                  voice: req.voice,
                  format: { type: "audio/pcm", rate: VOICE_PREVIEW_SAMPLE_RATE },
                },
              },
            },
          });
        }
      } else {
        sendJson({
          type: "session.update",
          session: {
            voice: req.voice,
            turn_detection: null,
            instructions: PREVIEW_SYSTEM_INSTRUCTION,
            audio: {
              input: { format: { type: "audio/pcm", rate: VOICE_PREVIEW_SAMPLE_RATE } },
              output: { format: { type: "audio/pcm", rate: VOICE_PREVIEW_SAMPLE_RATE } },
            },
          },
        });
      }

      sendJson({
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `Please say exactly: "${sampleText}"` }],
        },
      });
      sendJson(
        req.provider === "codex" && attempt.codexWire === "beta-v1"
          ? { type: "response.create", response: { modalities: ["audio", "text"] } }
          : { type: "response.create" },
      );
      turnSent = true;
    });

    ws.addEventListener("message", (event) => {
      if (settled) return;
      void decodeWsMessageText(event.data).then((text) => {
        if (settled || !text) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }

        if (req.provider === "gemini") {
          if (msg.error !== undefined) {
            fail(new HttpError(502, extractErrorMessage(msg, "Gemini voice preview failed")));
            return;
          }
          if (msg.setupComplete !== undefined && !turnSent) {
            turnSent = true;
            stage = "awaiting-audio";
            sendJson({
              clientContent: {
                turns: [
                  {
                    role: "user",
                    parts: [{ text: `Please say exactly: "${sampleText}"` }],
                  },
                ],
                turnComplete: true,
              },
            });
            // Keep StreamVoice's audio-clocked stream ticking with silence frames until audio starts.
            startGeminiSilencePulses();
            return;
          }
          const serverContent = msg.serverContent as Record<string, unknown> | undefined;
          if (serverContent) {
            const modelTurn = serverContent.modelTurn as { parts?: unknown[] } | undefined;
            if (Array.isArray(modelTurn?.parts)) {
              for (const part of modelTurn.parts) {
                const inlineData = (part as { inlineData?: { mimeType?: unknown; data?: unknown } })?.inlineData;
                const mimeType = typeof inlineData?.mimeType === "string" ? inlineData.mimeType : "";
                const data = typeof inlineData?.data === "string" ? inlineData.data : "";
                if (data && mimeType.toLowerCase().startsWith("audio/pcm")) {
                  sampleRate = parsePcmSampleRate(mimeType);
                  appendPcm(data);
                }
              }
            }
            if (serverContent.turnComplete === true) {
              if (totalBytes > 0) {
                finish();
              } else {
                fail(new HttpError(502, "Gemini voice preview produced no audio"));
              }
            }
          }
          return;
        }

        const type = typeof msg.type === "string" ? msg.type : "";
        if (type === "error") {
          fail(new HttpError(502, extractErrorMessage(msg, `${req.provider} voice preview failed`)));
          return;
        }
        if (type === "response.output_audio.delta" || type === "response.audio.delta") {
          const delta = typeof msg.delta === "string" ? msg.delta : "";
          if (delta) appendPcm(delta);
          return;
        }
        if (type === "response.output_audio.done" || type === "response.audio.done") {
          if (totalBytes > 0) finish();
          return;
        }
        if (type === "response.done") {
          const response = msg.response as Record<string, unknown> | undefined;
          if (response?.status === "failed") {
            const statusDetails = response.status_details as Record<string, unknown> | undefined;
            fail(
              new HttpError(
                502,
                extractErrorMessage(statusDetails ?? response, `${req.provider} voice preview failed`),
              ),
            );
            return;
          }
          finish();
        }
      });
    });

    ws.addEventListener("error", (event) => {
      const detail = extractWsErrorDetail(event);
      const suffix = detail ? `: ${detail}` : "";
      fail(new HttpError(502, `${req.provider} voice preview connection error (stage=${stage})${suffix}`), !opened);
    });

    ws.addEventListener("close", (event) => {
      if (settled) return;
      if (totalBytes > 0) {
        finish();
      } else {
        const reason = typeof event.reason === "string" && event.reason.trim() ? `: ${event.reason.trim()}` : "";
        fail(
          new HttpError(502, `${req.provider} voice preview closed without audio (stage=${stage}, code=${event.code})${reason}`),
          !opened,
        );
      }
    });
  });
}

/**
 * Synthesises a preview clip through the real gateway WebSocket realtime/live endpoint
 * for Codex, Grok, or Gemini (Antigravity native StreamVoice gRPC bridge).
 */
export async function synthesizeVoicePreviewViaGateway(
  req: VoicePreviewSynthesizeRequest,
  gateway: VoicePreviewGatewayContext,
  opts: { timeoutMs?: number; connectWebSocket?: ConnectPreviewWebSocket; geminiSilenceIntervalMs?: number } = {},
): Promise<Uint8Array> {
  const timeoutMs = opts.timeoutMs ?? VOICE_PREVIEW_DEFAULT_TIMEOUT_MS;
  const connectWs = opts.connectWebSocket ?? defaultConnectWebSocket;
  const geminiSilenceIntervalMs = opts.geminiSilenceIntervalMs ?? GEMINI_PREVIEW_SILENCE_INTERVAL_MS;
  const sampleText = voicePreviewSampleText(req.voice);
  const attempts = buildPreviewAttempts(req, gateway);
  const deadline = Date.now() + timeoutMs;

  let lastError: Error | undefined;
  for (let i = 0; i < attempts.length; i++) {
    const remainingMs = Math.max(1, deadline - Date.now());
    const outcome = await runPreviewAttempt(
      req,
      attempts[i]!,
      sampleText,
      connectWs,
      remainingMs,
      geminiSilenceIntervalMs,
    );
    if (outcome.wav) return outcome.wav;
    lastError = outcome.error ?? new HttpError(502, `${req.provider} voice preview failed`);
    const hasNext = i + 1 < attempts.length;
    if (!outcome.retryableHandshake || !hasNext || Date.now() >= deadline) {
      throw lastError;
    }
  }
  throw lastError ?? new HttpError(502, `${req.provider} voice preview failed`);
}

export function createVoicePreviewService(deps: VoicePreviewServiceDeps) {
  const cacheDir = deps.cacheDir ?? aisVoicePreviewsCacheDir();
  const inflight = new Map<string, Promise<Uint8Array>>();

  const cacheFilePath = (provider: VoiceProviderId, voice: string): string =>
    join(cacheDir, `${provider}-${voice}.wav`);

  async function readCachedWav(filePath: string): Promise<Uint8Array | undefined> {
    try {
      const data = new Uint8Array(await readFile(filePath));
      return isValidWavBuffer(data) ? data : undefined;
    } catch {
      return undefined;
    }
  }

  async function writeCachedWav(filePath: string, wav: Uint8Array): Promise<void> {
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(tmpPath, wav);
      await rename(tmpPath, filePath);
    } catch {
      await unlink(tmpPath).catch(() => undefined);
    }
  }

  return {
    cacheFilePath,
    async getPreview(req: VoicePreviewSynthesizeRequest): Promise<VoicePreviewResult> {
      const filePath = cacheFilePath(req.provider, req.voice);
      const cached = await readCachedWav(filePath);
      if (cached) {
        return { wav: cached, cached: true };
      }

      const key = `${req.provider}:${req.voice}`;
      let pending = inflight.get(key);
      if (!pending) {
        pending = (async () => {
          const wav = deps.synthesize
            ? await deps.synthesize(req)
            : await synthesizeVoicePreviewViaGateway(
                req,
                await deps.resolveGateway(req.provider, req.identity),
                {
                  timeoutMs: deps.timeoutMs,
                  connectWebSocket: deps.connectWebSocket,
                },
              );
          if (!isValidWavBuffer(wav)) {
            throw new HttpError(502, `invalid voice preview audio for ${req.provider} ${req.voice}`);
          }
          await writeCachedWav(filePath, wav);
          return wav;
        })().finally(() => {
          inflight.delete(key);
        });
        inflight.set(key, pending);
      }

      const wav = await pending;
      return { wav, cached: false };
    },
  };
}
