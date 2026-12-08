import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { aisVoicePreviewsCacheDir } from "../shared/ais-home.ts";
import { isClusterInternalHost } from "./t3-client.ts";
import { HttpError } from "./types.ts";
import type { VoiceAppSummary, VoiceProviderId, VoiceProviderSpec } from "./voice.ts";

export const VOICE_PREVIEW_SAMPLE_RATE = 24_000;
export const VOICE_PREVIEW_CHANNELS = 1;
export const VOICE_PREVIEW_BITS_PER_SAMPLE = 16;
export const VOICE_PREVIEW_HEADER_BYTES = 44;
export const VOICE_PREVIEW_DEFAULT_TIMEOUT_MS = 20_000;
/** 100 ms interval matches 16 kHz PCM16 100 ms chunk size (1.0x real-time for StreamVoice VAD). */
export const GEMINI_PREVIEW_SILENCE_INTERVAL_MS = 100;
/** 100 ms of 16 kHz PCM16 silence (1600 samples = 3200 zero bytes) to advance StreamVoice VAD after speech. */
export const GEMINI_PREVIEW_SILENCE_100MS_BASE64 = Buffer.from(new Uint8Array(3_200)).toString("base64");
const GEMINI_PREVIEW_INPUT_SAMPLE_RATE = 16_000;
/** Silence ticks (~4 s at 100 ms) before replaying the speech cue once if StreamVoice has not replied yet. */
const GEMINI_PREVIEW_RETRIGGER_SILENCE_TICKS = 40;
const MAX_PREVIEW_PCM_BYTES = 4 * 1024 * 1024;
const MAX_SETTINGS_PREVIEW_BYTES = 2 * 1024 * 1024;

/**
 * Generates a deterministic 700 ms 16 kHz mono PCM16 two-syllable speech-like cue
 * (100 ms silence lead-in + two formant-shaped voiced syllables) split into 100 ms chunks.
 * Antigravity's `StreamVoice` runs VAD on `mic_audio` rather than `user_transcript`, so a
 * speech-band voiced burst followed by silence triggers speech onset and end-of-speech cleanly.
 */
export function generateGeminiSpeechCueChunks(sampleRate = GEMINI_PREVIEW_INPUT_SAMPLE_RATE): Uint8Array[] {
  const chunkSamples = Math.round(sampleRate * 0.1);
  const totalChunks = 7; // 100 ms silence lead-in + 600 ms two-syllable voiced burst
  const totalSamples = chunkSamples * totalChunks;
  const raw = new Float64Array(totalSamples);

  const formantGain = (freq: number, center: number, bw: number): number => {
    const d = (freq - center) / bw;
    return 1 / (1 + d * d);
  };

  let phase = 0;
  let peak = 0;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    let env = 0;
    let f0 = 140;
    let f1 = 550;
    let f2 = 1750;
    let f3 = 2550;

    if (t >= 0.1 && t < 0.3) {
      // Syllable 1 (200 ms): rising pitch, front-mid vowel formants
      const u = (t - 0.1) / 0.2;
      env = Math.pow(Math.sin(Math.PI * u), 0.65);
      f0 = 135 + 22 * u;
      f1 = 540 + 40 * u;
      f2 = 1800 - 150 * u;
      f3 = 2550;
    } else if (t >= 0.36 && t < 0.66) {
      // Syllable 2 (300 ms): falling pitch, back-rounded vowel formants
      const u = (t - 0.36) / 0.3;
      env = Math.pow(Math.sin(Math.PI * u), 0.65);
      f0 = 158 - 36 * u;
      f1 = 460 - 40 * u;
      f2 = 980 - 180 * u;
      f3 = 2420;
    }

    if (env <= 0) continue;

    phase += (2 * Math.PI * f0) / sampleRate;
    let sample = 0;
    for (let k = 1; k <= 16; k++) {
      const freq = k * f0;
      if (freq >= sampleRate * 0.45) break;
      const tilt = 1 / (1 + 0.08 * k);
      const res =
        1.0 * formantGain(freq, f1, 80) +
        0.75 * formantGain(freq, f2, 120) +
        0.35 * formantGain(freq, f3, 180);
      sample += tilt * res * Math.sin(k * phase);
    }

    const value = sample * env;
    raw[i] = value;
    const abs = Math.abs(value);
    if (abs > peak) peak = abs;
  }

  const targetAmplitude = 13_000; // ~ -8 dBFS: clear speech level without clipping
  const scale = peak > 0 ? targetAmplitude / peak : 0;
  const chunks: Uint8Array[] = [];
  for (let c = 0; c < totalChunks; c++) {
    const buf = new Uint8Array(chunkSamples * 2);
    const view = new DataView(buf.buffer);
    const start = c * chunkSamples;
    for (let j = 0; j < chunkSamples; j++) {
      const clamped = Math.max(-32_768, Math.min(32_767, Math.round(raw[start + j]! * scale)));
      view.setInt16(j * 2, clamped, true);
    }
    chunks.push(buf);
  }
  return chunks;
}

export const GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64: readonly string[] = generateGeminiSpeechCueChunks().map((chunk) =>
  Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64"),
);

type PreviewStage = "connecting" | "awaiting-setup-complete" | "awaiting-audio" | "streaming-audio";

interface VoicePreviewAttempt {
  url: string;
  headers: Record<string, string>;
  protocols?: string[];
  codexWire?: "ga" | "beta-v1";
}

const PREVIEW_SYSTEM_INSTRUCTION =
  "You are recording a short voice sample. Say the requested sentence naturally, verbatim, and nothing else.";

function geminiPreviewSystemInstruction(sampleText: string): string {
  return (
    "You are recording a short voice sample. " +
    `As soon as the user speaks or you hear any sound, immediately reply by saying ONLY this exact sentence naturally, verbatim, and nothing else: "${sampleText}"`
  );
}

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
      if (settled || geminiSilenceIntervalMs <= 0 || silenceTimer !== undefined) return;
      let cueIndex = 0;
      let silenceTicksSinceCue = 0;
      let retriggered = false;

      const sendNextAudioFrame = () => {
        if (settled || totalBytes > 0 || ws.readyState !== WebSocket.OPEN) {
          stopSilencePulses();
          return;
        }
        let chunkBase64: string;
        if (cueIndex < GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64.length) {
          chunkBase64 = GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64[cueIndex]!;
          cueIndex += 1;
        } else {
          silenceTicksSinceCue += 1;
          if (!retriggered && silenceTicksSinceCue > GEMINI_PREVIEW_RETRIGGER_SILENCE_TICKS) {
            retriggered = true;
            cueIndex = 0;
            silenceTicksSinceCue = 0;
            chunkBase64 = GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64[cueIndex]!;
            cueIndex += 1;
          } else {
            chunkBase64 = GEMINI_PREVIEW_SILENCE_100MS_BASE64;
          }
        }
        sendJson({
          realtimeInput: {
            mediaChunks: [
              {
                mimeType: "audio/pcm;rate=16000",
                data: chunkBase64,
              },
            ],
          },
        });
      };

      silenceTimer = setInterval(sendNextAudioFrame, geminiSilenceIntervalMs);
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
              parts: [{ text: geminiPreviewSystemInstruction(sampleText) }],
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
            // Stream speech-like PCM16 cue followed by silence so StreamVoice VAD detects speech onset and end-of-speech.
            if (!settled) {
              startGeminiSilencePulses();
            }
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

export interface CodexSettingsPreviewAudio {
  bytes: Uint8Array;
  contentType: string;
}

const INTERNAL_PREVIEW_HOST_SUFFIXES = [
  ".internal",
  ".home.arpa",
  ".local",
  ".cluster.local",
  ".localhost",
] as const;

const AUDIO_CONTENT_TYPE_RE = /^audio\/[a-z0-9.+-]+$/;

function parseSafeExternalPreviewUrl(rawUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.port !== "" && parsed.port !== "443") return undefined;

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const host = rawHost.replace(/\.+$/, "");
  if (!host) return undefined;
  if (isIP(rawHost) !== 0 || isIP(host) !== 0) return undefined;

  const labels = host.split(".");
  if (labels.length < 2 || labels.some((label) => label.length === 0)) return undefined;
  if (host === "localhost") return undefined;
  if (INTERNAL_PREVIEW_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return undefined;
  if (isClusterInternalHost(host)) return undefined;

  return parsed.toString();
}

/**
 * Checks whether the gateway's Codex `/settings/voices` metadata includes a direct
 * preview audio URL for `canonicalVoice` and fetches it safely if present.
 */
export async function fetchCodexSettingsVoicePreview(
  proxyUrl: string,
  appName: string,
  token: string,
  canonicalVoice: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<CodexSettingsPreviewAudio | undefined> {
  const cleanProxy = proxyUrl.replace(/\/+$/, "");
  let metaRes: Response;
  try {
    metaRes = await fetchImpl(`${cleanProxy}/${encodeURIComponent(appName)}/settings/voices`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch {
    return undefined;
  }
  if (!metaRes.ok) return undefined;

  const data = (await metaRes.json().catch(() => undefined)) as
    | { voices?: unknown }
    | unknown[]
    | undefined;
  const list = Array.isArray(data) ? data : Array.isArray(data?.voices) ? data.voices : [];
  const targetLower = canonicalVoice.trim().toLowerCase();

  let previewUrl: string | undefined;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const candidateName =
      typeof rec.voice === "string"
        ? rec.voice
        : typeof rec.id === "string"
          ? rec.id
          : typeof rec.name === "string"
            ? rec.name
            : "";
    if (candidateName.trim().toLowerCase() !== targetLower) continue;
    const rawUrl =
      typeof rec.preview_url === "string"
        ? rec.preview_url.trim()
        : typeof rec.previewUrl === "string"
          ? rec.previewUrl.trim()
          : "";
    if (!rawUrl) continue;
    const safeUrl = parseSafeExternalPreviewUrl(rawUrl);
    if (safeUrl) {
      previewUrl = safeUrl;
      break;
    }
  }
  if (!previewUrl) return undefined;

  let audioRes: Response;
  try {
    audioRes = await fetchImpl(previewUrl, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch {
    return undefined;
  }
  if (!audioRes.ok) {
    void audioRes.body?.cancel().catch(() => undefined);
    return undefined;
  }

  const contentType = audioRes.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!AUDIO_CONTENT_TYPE_RE.test(contentType)) {
    void audioRes.body?.cancel().catch(() => undefined);
    return undefined;
  }

  const rawContentLength = audioRes.headers.get("content-length")?.trim();
  if (rawContentLength) {
    const declaredBytes = Number(rawContentLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_SETTINGS_PREVIEW_BYTES) {
      void audioRes.body?.cancel().catch(() => undefined);
      return undefined;
    }
  }

  if (!audioRes.body) return undefined;
  const reader = audioRes.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_SETTINGS_PREVIEW_BYTES) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore releaseLock errors if the reader was already released.
    }
  }

  if (totalBytes === 0) return undefined;
  return { bytes: concatUint8Arrays(chunks), contentType };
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
    async readCachedPreview(provider: VoiceProviderId, voice: string): Promise<Uint8Array | undefined> {
      return readCachedWav(cacheFilePath(provider, voice));
    },
    async writeCachedPreview(provider: VoiceProviderId, voice: string, wav: Uint8Array): Promise<void> {
      if (!isValidWavBuffer(wav)) return;
      await writeCachedWav(cacheFilePath(provider, voice), wav);
    },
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
