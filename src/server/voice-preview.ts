import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { aisVoicePreviewsCacheDir } from "../shared/ais-home.ts";
import { isClusterInternalHost } from "./t3-client.ts";
import { HttpError } from "./types.ts";
import type { VoiceAppSummary, VoiceProviderId, VoiceProviderSpec } from "./voice.ts";

export const VOICE_PREVIEW_SAMPLE_RATE = 24_000;
export const CLAUDE_TTS_PREVIEW_SAMPLE_RATE = 16_000;
export const VOICE_PREVIEW_CHANNELS = 1;
export const VOICE_PREVIEW_BITS_PER_SAMPLE = 16;
export const VOICE_PREVIEW_HEADER_BYTES = 44;
export const VOICE_PREVIEW_DEFAULT_TIMEOUT_MS = 20_000;
export const PERSONAPLEX_PREVIEW_DEFAULT_TIMEOUT_MS = 90_000;
export const PERSONAPLEX_PREVIEW_POST_READY_MAX_MS = 6_000;
export const PERSONAPLEX_PREVIEW_TARGET_SPEECH_MS = 3_000;
export const PERSONAPLEX_PREVIEW_TARGET_SPEECH_BYTES =
  Math.round((VOICE_PREVIEW_SAMPLE_RATE * PERSONAPLEX_PREVIEW_TARGET_SPEECH_MS) / 1000) * 2;
export const PERSONAPLEX_PREVIEW_INPUT_INTERVAL_MS = 100;
export const PERSONAPLEX_PREVIEW_SILENCE_RMS_THRESHOLD = 180;
/** 100 ms of 24 kHz mono PCM16 silence (2400 samples = 4800 zero bytes) prefixed with PersonaPlex 0x01 audio tag. */
const PERSONAPLEX_SILENCE_FRAME_100MS = (() => {
  const frame = new Uint8Array(1 + Math.round(VOICE_PREVIEW_SAMPLE_RATE * 0.1) * 2);
  frame[0] = 0x01;
  return frame;
})();
/** 100 ms interval matches 16 kHz PCM16 100 ms chunk size (1.0x real-time for StreamVoice VAD). */
export const GEMINI_PREVIEW_SILENCE_INTERVAL_MS = 100;
/** 100 ms of 16 kHz PCM16 silence (1600 samples = 3200 zero bytes) to advance StreamVoice VAD after speech. */
export const GEMINI_PREVIEW_SILENCE_100MS_BASE64 = Buffer.from(new Uint8Array(3_200)).toString("base64");
export const GEMINI_PREVIEW_INPUT_SAMPLE_RATE = 16_000;
/** 100 ms of 16 kHz mono PCM16 (1600 samples * 2 bytes). */
export const GEMINI_PREVIEW_TRIGGER_CHUNK_BYTES = 3_200;
/** Maximum spoken trigger duration sent to Gemini StreamVoice (2.5 s = 80,000 bytes at 16 kHz PCM16). */
export const GEMINI_PREVIEW_TRIGGER_MAX_DURATION_MS = 2_500;
export const GEMINI_PREVIEW_TRIGGER_MAX_BYTES =
  Math.round((GEMINI_PREVIEW_INPUT_SAMPLE_RATE * GEMINI_PREVIEW_TRIGGER_MAX_DURATION_MS) / 1000) * 2;
/** Cached 16 kHz mono PCM16 spoken trigger clip shared across all Gemini voices. */
export const GEMINI_PREVIEW_TRIGGER_CACHE_FILE = "_gemini-trigger-16k.pcm";
export const GEMINI_PREVIEW_TRIGGER_TEXT = "Hello, say hello.";
const GEMINI_PREVIEW_TRIGGER_GROK_VOICE = "Eve";
const GEMINI_TRIGGER_SYNTH_TIMEOUT_MS = 10_000;
/** Silence ticks (~4 s at 100 ms) before replaying the speech cue once if StreamVoice has not replied yet. */
const GEMINI_PREVIEW_RETRIGGER_SILENCE_TICKS = 40;
const MAX_PREVIEW_PCM_BYTES = 4 * 1024 * 1024;
const MAX_SETTINGS_PREVIEW_BYTES = 2 * 1024 * 1024;

const GROK_TRIGGER_SPEC: VoiceProviderSpec = {
  id: "grok",
  label: "Grok",
  transport: "websocket",
  defaultModel: "grok-voice",
  models: ["grok-voice"],
  defaultVoice: GEMINI_PREVIEW_TRIGGER_GROK_VOICE,
  voices: [GEMINI_PREVIEW_TRIGGER_GROK_VOICE],
  pathSuffix: "/xai/v1/realtime",
};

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

/**
 * Resamples signed 16-bit little-endian PCM to 16 kHz mono PCM16, capped to `maxDurationMs`.
 * Uses a triangular anti-aliasing filter when downsampling (for example 24 kHz -> 16 kHz)
 * and linear interpolation when upsampling.
 */
export function downsamplePcm16To16k(
  pcm: Uint8Array,
  sourceSampleRate: number,
  sourceChannels = 1,
  maxDurationMs = GEMINI_PREVIEW_TRIGGER_MAX_DURATION_MS,
): Uint8Array {
  if (
    !Number.isFinite(sourceSampleRate) ||
    sourceSampleRate < 8_000 ||
    sourceSampleRate > 96_000 ||
    !Number.isInteger(sourceChannels) ||
    sourceChannels < 1 ||
    maxDurationMs <= 0
  ) {
    return new Uint8Array(0);
  }

  const frameBytes = sourceChannels * 2;
  const sourceFrames = Math.floor(pcm.byteLength / frameBytes);
  if (sourceFrames <= 0) return new Uint8Array(0);

  const targetRate = GEMINI_PREVIEW_INPUT_SAMPLE_RATE;
  const maxOutSamples = Math.max(1, Math.round((targetRate * maxDurationMs) / 1000));

  if (sourceSampleRate === targetRate && sourceChannels === 1) {
    const byteLen = Math.min(sourceFrames, maxOutSamples) * 2;
    return pcm.slice(0, byteLen);
  }

  const view = new DataView(pcm.buffer, pcm.byteOffset, sourceFrames * frameBytes);
  const mono = new Float64Array(sourceFrames);
  if (sourceChannels === 1) {
    for (let i = 0; i < sourceFrames; i++) {
      mono[i] = view.getInt16(i * 2, true);
    }
  } else {
    for (let i = 0; i < sourceFrames; i++) {
      let sum = 0;
      const base = i * frameBytes;
      for (let ch = 0; ch < sourceChannels; ch++) {
        sum += view.getInt16(base + ch * 2, true);
      }
      mono[i] = sum / sourceChannels;
    }
  }

  const outSamples = Math.min(maxOutSamples, Math.floor((sourceFrames * targetRate) / sourceSampleRate));
  if (outSamples <= 0) return new Uint8Array(0);

  const out = new Uint8Array(outSamples * 2);
  const outView = new DataView(out.buffer);
  const ratio = sourceSampleRate / targetRate;

  if (ratio > 1) {
    // Downsampling: triangular anti-aliasing filter with radius equal to the decimation ratio.
    const radius = ratio;
    for (let i = 0; i < outSamples; i++) {
      const center = i * ratio;
      const start = Math.max(0, Math.ceil(center - radius));
      const end = Math.min(sourceFrames - 1, Math.floor(center + radius));
      let weightedSum = 0;
      let weightTotal = 0;
      for (let k = start; k <= end; k++) {
        const w = 1 - Math.abs(k - center) / radius;
        if (w <= 0) continue;
        weightedSum += mono[k]! * w;
        weightTotal += w;
      }
      const value = weightTotal > 0 ? weightedSum / weightTotal : mono[Math.min(sourceFrames - 1, Math.round(center))]!;
      const clamped = Math.max(-32_768, Math.min(32_767, Math.round(value)));
      outView.setInt16(i * 2, clamped, true);
    }
  } else {
    // Upsampling: linear interpolation.
    for (let i = 0; i < outSamples; i++) {
      const center = i * ratio;
      const left = Math.min(sourceFrames - 1, Math.floor(center));
      const right = Math.min(sourceFrames - 1, left + 1);
      const frac = center - left;
      const value = mono[left]! * (1 - frac) + mono[right]! * frac;
      const clamped = Math.max(-32_768, Math.min(32_767, Math.round(value)));
      outView.setInt16(i * 2, clamped, true);
    }
  }

  return out;
}

/**
 * Extracts raw PCM16 samples from a RIFF/WAVE buffer and resamples them to 16 kHz mono PCM16,
 * capped to `maxDurationMs` for use as a Gemini StreamVoice speech trigger.
 */
export function extractGeminiTriggerPcm16FromWav(
  wav: Uint8Array,
  maxDurationMs = GEMINI_PREVIEW_TRIGGER_MAX_DURATION_MS,
): Uint8Array | undefined {
  if (!isValidWavBuffer(wav)) return undefined;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

  let audioFormat: number | undefined;
  let channels: number | undefined;
  let sampleRate: number | undefined;
  let bitsPerSample: number | undefined;
  let dataSlice: Uint8Array | undefined;

  let offset = 12;
  while (offset + 8 <= wav.byteLength) {
    const id =
      String.fromCharCode(wav[offset]!, wav[offset + 1]!, wav[offset + 2]!, wav[offset + 3]!);
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    const available = Math.max(0, wav.byteLength - bodyStart);
    const chunkLen = Math.min(size, available);

    if (id === "fmt " && chunkLen >= 16) {
      audioFormat = view.getUint16(bodyStart, true);
      channels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (id === "data") {
      dataSlice = wav.subarray(bodyStart, bodyStart + chunkLen);
    }

    const paddedSize = size + (size % 2);
    if (bodyStart + paddedSize <= offset) break;
    offset = bodyStart + paddedSize;
  }

  if (
    audioFormat !== 1 ||
    bitsPerSample !== 16 ||
    !channels ||
    channels < 1 ||
    !sampleRate ||
    !dataSlice ||
    dataSlice.byteLength < channels * 2
  ) {
    return undefined;
  }

  const pcm16k = downsamplePcm16To16k(dataSlice, sampleRate, channels, maxDurationMs);
  return pcm16k.byteLength > 0 ? pcm16k : undefined;
}

/**
 * Splits 16 kHz mono PCM16 bytes into 100 ms (`3,200`-byte) base64 chunks for Gemini `StreamVoice`,
 * zero-padding the final chunk when needed so every frame is exactly 100 ms.
 */
export function chunkPcm16ForGeminiTrigger(pcm16k: Uint8Array): string[] {
  if (pcm16k.byteLength === 0) return [];
  const chunks: string[] = [];
  for (let offset = 0; offset < pcm16k.byteLength; offset += GEMINI_PREVIEW_TRIGGER_CHUNK_BYTES) {
    const end = Math.min(offset + GEMINI_PREVIEW_TRIGGER_CHUNK_BYTES, pcm16k.byteLength);
    const slice = pcm16k.subarray(offset, end);
    if (slice.byteLength === GEMINI_PREVIEW_TRIGGER_CHUNK_BYTES) {
      chunks.push(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString("base64"));
    } else {
      const padded = new Uint8Array(GEMINI_PREVIEW_TRIGGER_CHUNK_BYTES);
      padded.set(slice, 0);
      chunks.push(Buffer.from(padded.buffer, padded.byteOffset, padded.byteLength).toString("base64"));
    }
  }
  return chunks;
}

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
  geminiSilenceIntervalMs?: number;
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

const PERSONAPLEX_TRIGGER_FRAMES: readonly Uint8Array[] = generateGeminiSpeechCueChunks(
  VOICE_PREVIEW_SAMPLE_RATE,
).map((pcm) => {
  const frame = new Uint8Array(1 + pcm.byteLength);
  frame[0] = 0x01;
  frame.set(pcm, 1);
  return frame;
});

function pcm16Rms(pcm: Uint8Array): number {
  const samples = Math.floor(pcm.byteLength / 2);
  if (samples === 0) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, samples * 2);
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = view.getInt16(i * 2, true);
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

async function decodeWsMessageBytes(data: unknown): Promise<Uint8Array | undefined> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  return undefined;
}

function personaplexPreviewTextPrompt(sampleText: string): string {
  return `You are a friendly voice assistant recording a short voice preview. Greet the user warmly and say: "${sampleText}"`;
}

function buildPreviewAttempts(
  req: VoicePreviewSynthesizeRequest,
  gateway: VoicePreviewGatewayContext,
  sampleText: string,
): VoicePreviewAttempt[] {
  const wsBase = toWebSocketBase(gateway.proxyUrl);
  const appSegment = encodeURIComponent(gateway.app.name);
  const authHeader = { authorization: `Bearer ${gateway.token}` };

  if (req.provider === "personaplex") {
    const url = new URL(`${wsBase}/${appSegment}/personaplex/api/chat`);
    const voicePrompt = req.voice.endsWith(".pt") ? req.voice : `${req.voice}.pt`;
    url.searchParams.set("voice_prompt", voicePrompt);
    url.searchParams.set("text_prompt", personaplexPreviewTextPrompt(sampleText));
    url.searchParams.set("format", "pcm16");
    return [
      {
        url: url.toString(),
        headers: {},
        protocols: [`personaplex-client-secret.${gateway.token}`],
      },
    ];
  }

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
  if (req.provider === "claude") {
    return [
      {
        url: `${wsBase}/${appSegment}/api/ws/text_to_speech/text_stream?output_format=pcm_16000&voice=${encodeURIComponent(req.voice)}`,
        headers: authHeader,
      },
    ];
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
  geminiTriggerChunksBase64?: readonly string[],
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

    const triggerChunks =
      geminiTriggerChunksBase64 && geminiTriggerChunksBase64.length > 0
        ? geminiTriggerChunksBase64
        : GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64;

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
        if (cueIndex < triggerChunks.length) {
          chunkBase64 = triggerChunks[cueIndex]!;
          cueIndex += 1;
        } else {
          silenceTicksSinceCue += 1;
          if (!retriggered && silenceTicksSinceCue > GEMINI_PREVIEW_RETRIGGER_SILENCE_TICKS) {
            retriggered = true;
            cueIndex = 0;
            silenceTicksSinceCue = 0;
            chunkBase64 = triggerChunks[cueIndex]!;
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

function runPersonaplexPreviewAttempt(
  req: VoicePreviewSynthesizeRequest,
  attempt: VoicePreviewAttempt,
  connectWs: ConnectPreviewWebSocket,
  timeoutMs: number,
  opts: {
    postReadyMaxMs?: number;
    targetSpeechBytes?: number;
    inputIntervalMs?: number;
  } = {},
): Promise<SingleAttemptOutcome> {
  const postReadyMaxMs = opts.postReadyMaxMs ?? PERSONAPLEX_PREVIEW_POST_READY_MAX_MS;
  const targetSpeechBytes = opts.targetSpeechBytes ?? PERSONAPLEX_PREVIEW_TARGET_SPEECH_BYTES;
  const inputIntervalMs = opts.inputIntervalMs ?? PERSONAPLEX_PREVIEW_INPUT_INTERVAL_MS;

  return new Promise<SingleAttemptOutcome>((resolve) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let nonSilentBytes = 0;
    let settled = false;
    let opened = false;
    let ready = false;
    let stage: PreviewStage = "connecting";
    let inputTimer: ReturnType<typeof setInterval> | undefined;
    let postReadyTimer: ReturnType<typeof setTimeout> | undefined;
    let ws: WebSocket;
    const decoder = new TextDecoder();

    const stopTimers = () => {
      clearTimeout(overallTimer);
      if (inputTimer !== undefined) {
        clearInterval(inputTimer);
        inputTimer = undefined;
      }
      if (postReadyTimer !== undefined) {
        clearTimeout(postReadyTimer);
        postReadyTimer = undefined;
      }
    };

    const cleanup = (closeReason?: string) => {
      stopTimers();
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
      resolve({ wav: encodePcm16Wav(concatUint8Arrays(chunks), VOICE_PREVIEW_SAMPLE_RATE, VOICE_PREVIEW_CHANNELS) });
    };

    const overallTimer = setTimeout(() => {
      if (totalBytes > 0) {
        finish();
        return;
      }
      fail(new HttpError(504, `voice preview timed out after ${Math.round(timeoutMs / 1000)}s (${req.provider}, stage=${stage})`));
    }, timeoutMs);

    try {
      ws = connectWs(attempt.url, attempt.headers, attempt.protocols);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      fail(new HttpError(502, err instanceof Error ? err.message : "failed to open voice preview socket"), true);
      return;
    }

    const startInputFrames = () => {
      if (settled || inputTimer !== undefined) return;
      let frameIdx = 0;
      const sendNextFrame = () => {
        if (settled || ws.readyState !== WebSocket.OPEN) {
          if (inputTimer !== undefined) {
            clearInterval(inputTimer);
            inputTimer = undefined;
          }
          return;
        }
        const frame =
          frameIdx < PERSONAPLEX_TRIGGER_FRAMES.length
            ? PERSONAPLEX_TRIGGER_FRAMES[frameIdx]!
            : PERSONAPLEX_SILENCE_FRAME_100MS;
        frameIdx += 1;
        try {
          ws.send(frame);
        } catch (err) {
          fail(new HttpError(502, err instanceof Error ? err.message : "failed to send PersonaPlex preview frame"));
        }
      };

      sendNextFrame();
      if (!settled && inputIntervalMs > 0) {
        inputTimer = setInterval(sendNextFrame, inputIntervalMs);
      }
    };

    ws.addEventListener("open", () => {
      if (settled) return;
      opened = true;
      stage = "awaiting-setup-complete";
    });

    ws.addEventListener("message", (event) => {
      if (settled) return;
      void decodeWsMessageBytes(event.data).then((bytes) => {
        if (settled || !bytes || bytes.byteLength === 0) return;
        const kind = bytes[0];
        const payload = bytes.subarray(1);

        if (kind === 0x03) {
          // JSON status frame while worker scales/starts; keep waiting unless an explicit error is reported.
          const rawJson = decoder.decode(payload).trim();
          if (rawJson) {
            try {
              const parsed = JSON.parse(rawJson) as Record<string, unknown>;
              if (parsed.status === "error" || parsed.error !== undefined) {
                fail(new HttpError(502, extractErrorMessage(parsed, "PersonaPlex voice preview failed")));
              }
            } catch {
              // Non-JSON status message; keep waiting.
            }
          }
          return;
        }

        if (kind === 0x00) {
          if (!ready) {
            ready = true;
            stage = "awaiting-audio";
            postReadyTimer = setTimeout(() => {
              if (totalBytes > 0) {
                finish();
              } else {
                fail(new HttpError(502, `voice preview produced no audio for ${req.provider} ${req.voice}`));
              }
            }, postReadyMaxMs);
            startInputFrames();
          }
          return;
        }

        if (kind === 0x01) {
          const usableLen = payload.byteLength - (payload.byteLength % 2);
          if (usableLen < 2) return;
          stage = "streaming-audio";
          const pcm = payload.slice(0, usableLen);
          if (totalBytes + pcm.byteLength > MAX_PREVIEW_PCM_BYTES) {
            finish();
            return;
          }
          chunks.push(pcm);
          totalBytes += pcm.byteLength;
          if (pcm16Rms(pcm) >= PERSONAPLEX_PREVIEW_SILENCE_RMS_THRESHOLD) {
            nonSilentBytes += pcm.byteLength;
          }
          if (nonSilentBytes >= targetSpeechBytes) {
            finish();
          }
        }
      });
    });

    ws.addEventListener("error", (event) => {
      if (totalBytes > 0) {
        finish();
        return;
      }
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

function extractClaudeTtsErrorDetail(payload: Record<string, unknown>, fallback: string): string {
  const parts: string[] = [];
  if (typeof payload.error_code === "string" && payload.error_code.trim()) {
    parts.push(payload.error_code.trim());
  }
  if (typeof payload.message === "string" && payload.message.trim()) {
    parts.push(payload.message.trim());
  }
  if (typeof payload.detail === "string" && payload.detail.trim()) {
    parts.push(payload.detail.trim());
  }
  if (parts.length > 0) return parts.join(": ").slice(0, 240);
  return extractErrorMessage(payload, fallback);
}

function runClaudeTtsPreviewAttempt(
  req: VoicePreviewSynthesizeRequest,
  attempt: VoicePreviewAttempt,
  sampleText: string,
  connectWs: ConnectPreviewWebSocket,
  timeoutMs: number,
): Promise<SingleAttemptOutcome> {
  return new Promise<SingleAttemptOutcome>((resolve) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let settled = false;
    let opened = false;
    let errorReceived = false;
    let stage: PreviewStage = "connecting";
    let ws: WebSocket;

    const cleanup = (closeReason?: string) => {
      clearTimeout(timer);
      if (ws) {
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("message", onMessage);
        ws.removeEventListener("error", onError);
        ws.removeEventListener("close", onClose);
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
        resolve({ error: new HttpError(502, "claude voice preview returned no audio") });
        return;
      }
      resolve({ wav: encodePcm16Wav(concatUint8Arrays(chunks), CLAUDE_TTS_PREVIEW_SAMPLE_RATE, VOICE_PREVIEW_CHANNELS) });
    };

    const timer = setTimeout(() => {
      if (totalBytes > 0 && !errorReceived) {
        finish();
        return;
      }
      fail(new HttpError(504, `voice preview timed out after ${Math.round(timeoutMs / 1000)}s (${req.provider}, stage=${stage})`));
    }, timeoutMs);

    const onOpen = () => {
      if (settled) return;
      opened = true;
      stage = "awaiting-audio";
      try {
        ws.send(JSON.stringify({ type: "text_chunk", text: sampleText }));
        ws.send(JSON.stringify({ type: "close_stream" }));
      } catch (err) {
        fail(new HttpError(502, err instanceof Error ? err.message : "failed to send claude voice preview frame"));
      }
    };

    const appendBinaryBytes = (bytes: Uint8Array) => {
      if (settled || bytes.byteLength === 0) return;
      stage = "streaming-audio";
      const remaining = MAX_PREVIEW_PCM_BYTES - totalBytes;
      if (remaining <= 0) return;
      const slice = bytes.byteLength > remaining ? bytes.subarray(0, remaining) : bytes;
      chunks.push(slice.slice());
      totalBytes += slice.byteLength;
    };

    const onMessage = (event: MessageEvent) => {
      if (settled) return;
      const data = event.data;
      if (typeof data === "string") {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(data) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof msg.type === "string" ? msg.type : "";
        if (type === "SpeechComplete") {
          finish();
          return;
        }
        if (type === "SpeechError" || type === "error") {
          errorReceived = true;
          fail(new HttpError(502, extractClaudeTtsErrorDetail(msg, "claude voice preview failed")));
          return;
        }
        return;
      }

      if (data instanceof ArrayBuffer) {
        appendBinaryBytes(new Uint8Array(data));
        return;
      }
      if (ArrayBuffer.isView(data)) {
        appendBinaryBytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        return;
      }
      void decodeWsMessageBytes(data).then((bytes) => {
        if (bytes) appendBinaryBytes(bytes);
      });
    };

    const onError = (event: Event) => {
      if (settled) return;
      const detail = extractWsErrorDetail(event);
      const suffix = detail ? `: ${detail}` : "";
      fail(new HttpError(502, `${req.provider} voice preview connection error (stage=${stage})${suffix}`), !opened);
    };

    const onClose = (event: CloseEvent) => {
      if (settled) return;
      if (totalBytes > 0 && !errorReceived) {
        finish();
      } else {
        const reason = typeof event.reason === "string" && event.reason.trim() ? `: ${event.reason.trim()}` : "";
        fail(
          new HttpError(502, `${req.provider} voice preview closed without audio (stage=${stage}, code=${event.code})${reason}`),
          !opened,
        );
      }
    };

    try {
      ws = connectWs(attempt.url, attempt.headers, attempt.protocols);
      ws.binaryType = "arraybuffer";
    } catch (err) {
      fail(new HttpError(502, err instanceof Error ? err.message : "failed to open voice preview socket"), true);
      return;
    }

    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

/**
 * Synthesises a preview clip through the real gateway WebSocket realtime/live endpoint
 * for Codex, Grok, Gemini (Antigravity native StreamVoice gRPC bridge), Claude TTS, or PersonaPlex.
 */
export async function synthesizeVoicePreviewViaGateway(
  req: VoicePreviewSynthesizeRequest,
  gateway: VoicePreviewGatewayContext,
  opts: {
    timeoutMs?: number;
    connectWebSocket?: ConnectPreviewWebSocket;
    geminiSilenceIntervalMs?: number;
    geminiTriggerChunksBase64?: readonly string[];
    sampleText?: string;
    personaplexPostReadyMaxMs?: number;
    personaplexTargetSpeechBytes?: number;
    personaplexInputIntervalMs?: number;
  } = {},
): Promise<Uint8Array> {
  const timeoutMs =
    opts.timeoutMs ??
    (req.provider === "personaplex" ? PERSONAPLEX_PREVIEW_DEFAULT_TIMEOUT_MS : VOICE_PREVIEW_DEFAULT_TIMEOUT_MS);
  const connectWs = opts.connectWebSocket ?? defaultConnectWebSocket;
  const geminiSilenceIntervalMs = opts.geminiSilenceIntervalMs ?? GEMINI_PREVIEW_SILENCE_INTERVAL_MS;
  const sampleText = opts.sampleText ?? voicePreviewSampleText(req.voice);
  const attempts = buildPreviewAttempts(req, gateway, sampleText);
  const deadline = Date.now() + timeoutMs;

  let lastError: Error | undefined;
  for (let i = 0; i < attempts.length; i++) {
    const remainingMs = Math.max(1, deadline - Date.now());
    const outcome =
      req.provider === "personaplex"
        ? await runPersonaplexPreviewAttempt(req, attempts[i]!, connectWs, remainingMs, {
            postReadyMaxMs: opts.personaplexPostReadyMaxMs,
            targetSpeechBytes: opts.personaplexTargetSpeechBytes,
            inputIntervalMs: opts.personaplexInputIntervalMs,
          })
        : req.provider === "claude"
          ? await runClaudeTtsPreviewAttempt(req, attempts[i]!, sampleText, connectWs, remainingMs)
          : await runPreviewAttempt(
              req,
              attempts[i]!,
              sampleText,
              connectWs,
              remainingMs,
              geminiSilenceIntervalMs,
              opts.geminiTriggerChunksBase64,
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
  let inflightGeminiTrigger: Promise<readonly string[]> | undefined;

  const cacheFilePath = (provider: VoiceProviderId, voice: string): string =>
    join(cacheDir, `${provider}-${voice}.wav`);
  const geminiTriggerCachePath = (): string => join(cacheDir, GEMINI_PREVIEW_TRIGGER_CACHE_FILE);

  async function readCachedWav(filePath: string): Promise<Uint8Array | undefined> {
    try {
      const data = new Uint8Array(await readFile(filePath));
      return isValidWavBuffer(data) ? data : undefined;
    } catch {
      return undefined;
    }
  }

  async function writeCachedBytes(filePath: string, bytes: Uint8Array): Promise<void> {
    const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(tmpPath, bytes);
      await rename(tmpPath, filePath);
    } catch {
      await unlink(tmpPath).catch(() => undefined);
    }
  }

  async function readCachedGeminiTriggerPcm(): Promise<Uint8Array | undefined> {
    try {
      const data = new Uint8Array(await readFile(geminiTriggerCachePath()));
      if (data.byteLength < 2 || data.byteLength % 2 !== 0 || data.byteLength > GEMINI_PREVIEW_TRIGGER_MAX_BYTES) {
        return undefined;
      }
      return data;
    } catch {
      return undefined;
    }
  }

  /**
   * Returns 100 ms 16 kHz mono PCM16 spoken trigger chunks for Gemini StreamVoice.
   * Synthesizes a short spoken English clip once via Grok, caches it on disk in
   * `_gemini-trigger-16k.pcm`, and falls back to the synthetic cue if Grok is unavailable.
   */
  async function resolveGeminiTriggerChunks(): Promise<readonly string[]> {
    const cachedPcm = await readCachedGeminiTriggerPcm();
    if (cachedPcm) {
      const chunks = chunkPcm16ForGeminiTrigger(cachedPcm);
      if (chunks.length > 0) return chunks;
    }

    if (!inflightGeminiTrigger) {
      inflightGeminiTrigger = (async (): Promise<readonly string[]> => {
        try {
          const grokGateway = await deps.resolveGateway("grok");
          const triggerTimeoutMs = Math.min(
            deps.timeoutMs ?? VOICE_PREVIEW_DEFAULT_TIMEOUT_MS,
            GEMINI_TRIGGER_SYNTH_TIMEOUT_MS,
          );
          const grokWav = await synthesizeVoicePreviewViaGateway(
            {
              provider: "grok",
              voice: GEMINI_PREVIEW_TRIGGER_GROK_VOICE,
              spec: GROK_TRIGGER_SPEC,
            },
            grokGateway,
            {
              timeoutMs: triggerTimeoutMs,
              connectWebSocket: deps.connectWebSocket,
              sampleText: GEMINI_PREVIEW_TRIGGER_TEXT,
            },
          );
          const pcm16k = extractGeminiTriggerPcm16FromWav(grokWav);
          if (pcm16k && pcm16k.byteLength > 0) {
            await writeCachedBytes(geminiTriggerCachePath(), pcm16k);
            const chunks = chunkPcm16ForGeminiTrigger(pcm16k);
            if (chunks.length > 0) return chunks;
          }
        } catch {
          // Grok gateway is unavailable or failed; fall back to synthetic speech cue.
        }
        return GEMINI_PREVIEW_TRIGGER_CHUNKS_BASE64;
      })().finally(() => {
        inflightGeminiTrigger = undefined;
      });
    }

    return inflightGeminiTrigger;
  }

  return {
    cacheFilePath,
    geminiTriggerCachePath,
    async readCachedPreview(provider: VoiceProviderId, voice: string): Promise<Uint8Array | undefined> {
      return readCachedWav(cacheFilePath(provider, voice));
    },
    async writeCachedPreview(provider: VoiceProviderId, voice: string, wav: Uint8Array): Promise<void> {
      if (!isValidWavBuffer(wav)) return;
      await writeCachedBytes(cacheFilePath(provider, voice), wav);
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
          let wav: Uint8Array;
          if (deps.synthesize) {
            wav = await deps.synthesize(req);
          } else {
            const gateway = await deps.resolveGateway(req.provider, req.identity);
            const geminiTriggerChunksBase64 =
              req.provider === "gemini" ? await resolveGeminiTriggerChunks() : undefined;
            wav = await synthesizeVoicePreviewViaGateway(req, gateway, {
              timeoutMs: deps.timeoutMs,
              connectWebSocket: deps.connectWebSocket,
              geminiSilenceIntervalMs: deps.geminiSilenceIntervalMs,
              geminiTriggerChunksBase64,
            });
          }
          if (!isValidWavBuffer(wav)) {
            throw new HttpError(502, `invalid voice preview audio for ${req.provider} ${req.voice}`);
          }
          await writeCachedBytes(filePath, wav);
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
