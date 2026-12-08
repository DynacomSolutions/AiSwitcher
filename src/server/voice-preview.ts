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
export const VOICE_PREVIEW_DEFAULT_TIMEOUT_MS = 12_000;
const MAX_PREVIEW_PCM_BYTES = 4 * 1024 * 1024;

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

/**
 * Synthesises a preview clip through the real gateway WebSocket realtime/live endpoint
 * for Codex, Grok, or Gemini (Antigravity native StreamVoice gRPC bridge).
 */
export async function synthesizeVoicePreviewViaGateway(
  req: VoicePreviewSynthesizeRequest,
  gateway: VoicePreviewGatewayContext,
  opts: { timeoutMs?: number; connectWebSocket?: ConnectPreviewWebSocket } = {},
): Promise<Uint8Array> {
  const timeoutMs = opts.timeoutMs ?? VOICE_PREVIEW_DEFAULT_TIMEOUT_MS;
  const connectWs = opts.connectWebSocket ?? defaultConnectWebSocket;
  const sampleText = voicePreviewSampleText(req.voice);
  const wsBase = toWebSocketBase(gateway.proxyUrl);
  const appSegment = encodeURIComponent(gateway.app.name);

  let wsUrl: string;
  if (req.provider === "codex") {
    wsUrl = `${wsBase}/${appSegment}/v1/realtime?model=${encodeURIComponent(req.spec.defaultModel)}`;
  } else if (req.provider === "grok") {
    wsUrl = `${wsBase}/${appSegment}/xai/v1/realtime`;
  } else {
    wsUrl = `${wsBase}/${appSegment}/v1beta/live`;
  }

  return await new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let sampleRate = VOICE_PREVIEW_SAMPLE_RATE;
    let settled = false;
    let turnSent = false;
    let ws: WebSocket;

    const cleanup = (closeReason?: string) => {
      clearTimeout(timer);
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

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup("error");
      reject(err);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup("done");
      if (chunks.length === 0 || totalBytes === 0) {
        reject(new HttpError(502, `voice preview produced no audio for ${req.provider} ${req.voice}`));
        return;
      }
      resolve(encodePcm16Wav(concatUint8Arrays(chunks), sampleRate, VOICE_PREVIEW_CHANNELS));
    };

    const timer = setTimeout(() => {
      fail(new HttpError(504, `voice preview timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    try {
      ws = connectWs(wsUrl, { authorization: `Bearer ${gateway.token}` });
    } catch (err) {
      fail(new HttpError(502, err instanceof Error ? err.message : "failed to open voice preview socket"));
      return;
    }

    const sendJson = (payload: unknown) => {
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        fail(new HttpError(502, err instanceof Error ? err.message : "failed to send voice preview frame"));
      }
    };

    const appendPcm = (b64: string) => {
      const bytes = decodeBase64(b64);
      if (bytes.byteLength === 0) return;
      if (totalBytes + bytes.byteLength > MAX_PREVIEW_PCM_BYTES) {
        finish();
        return;
      }
      chunks.push(bytes);
      totalBytes += bytes.byteLength;
    };

    ws.addEventListener("open", () => {
      if (settled) return;
      if (req.provider === "gemini") {
        sendJson({
          setup: {
            model: req.spec.defaultModel,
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

      if (req.provider === "codex") {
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
      sendJson({ type: "response.create" });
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

    ws.addEventListener("error", () => {
      fail(new HttpError(502, `${req.provider} voice preview connection error`));
    });

    ws.addEventListener("close", (event) => {
      if (settled) return;
      if (totalBytes > 0) {
        finish();
      } else {
        const reason = typeof event.reason === "string" && event.reason.trim() ? `: ${event.reason.trim()}` : "";
        fail(new HttpError(502, `${req.provider} voice preview closed without audio (${event.code})${reason}`));
      }
    });
  });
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
