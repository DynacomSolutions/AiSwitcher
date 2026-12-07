import { api } from "@/lib/api";
import type { VoiceProviderId, VoiceSessionInfo } from "@/types/api";
import type { MicMode, VoiceState } from "./model";

export interface VoiceEngineCallbacks {
  onStateChange: (state: VoiceState) => void;
  onError: (message: string) => void;
  onUserTranscript: (text: string) => void;
  onAssistantTranscript: (text: string, isFinal: boolean) => void;
  onToolSendToThread: (text: string) => Promise<{ ok: boolean; detail?: string }>;
  onAnalysersReady: (input: AnalyserNode | null, output: AnalyserNode | null) => void;
}

export interface VoiceConnectOptions {
  provider: VoiceProviderId;
  model: string;
  voice: string;
  app?: string;
  instructions: string;
  micMode: MicMode;
  muted: boolean;
}

const SEND_TO_THREAD_TOOL = {
  name: "send_to_thread",
  description:
    "Send an instruction, prompt, or update to the linked T3 Code thread so the coding agent acts on it immediately.",
  parameters: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "Clear instruction or message to post to the T3 Code thread.",
      },
    },
    required: ["text"],
  },
};

function float32ToPcm16Base64(input: Float32Array): string {
  const buffer = new ArrayBuffer(input.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64Pcm16ToFloat32(b64: string): Float32Array<ArrayBuffer> {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const sampleCount = Math.floor(len / 2);
  const out = new Float32Array(new ArrayBuffer(sampleCount * 4));
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}

function downsample(buffer: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return buffer;
  const ratio = fromRate / toRate;
  const newLength = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(buffer.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += buffer[j];
      count++;
    }
    result[i] = count > 0 ? sum / count : 0;
  }
  return result;
}

export class VoiceSessionEngine {
  private callbacks: VoiceEngineCallbacks;
  private audioCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private ws: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private remoteAudioEl: HTMLAudioElement | null = null;
  private nextPlayTime = 0;
  private speakingResetTimer: number | null = null;
  private activeProvider: VoiceProviderId | null = null;
  private muted = false;
  private micMode: MicMode = "open";
  private pttPressed = false;
  private assistantDraft = "";
  private closed = false;

  constructor(callbacks: VoiceEngineCallbacks) {
    this.callbacks = callbacks;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.syncTrackEnabled();
  }

  setMicMode(mode: MicMode): void {
    this.micMode = mode;
    if (mode === "open") this.pttPressed = false;
    this.syncTrackEnabled();
  }

  setPttPressed(pressed: boolean): void {
    const wasPressed = this.pttPressed;
    this.pttPressed = pressed;
    this.syncTrackEnabled();
    if (this.micMode === "ptt" && wasPressed && !pressed) {
      this.commitTurn();
    }
  }

  private canTransmitMic(): boolean {
    if (this.muted) return false;
    if (this.micMode === "ptt") return this.pttPressed;
    return true;
  }

  private syncTrackEnabled(): void {
    const enabled = this.canTransmitMic();
    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        track.enabled = enabled;
      }
    }
  }

  async connect(opts: VoiceConnectOptions): Promise<void> {
    this.disconnect();
    this.closed = false;
    this.activeProvider = opts.provider;
    this.muted = opts.muted;
    this.micMode = opts.micMode;
    this.assistantDraft = "";
    this.callbacks.onStateChange("connecting");

    try {
      await this.setupAudio();
      const { session } = await api.createVoiceSession({
        provider: opts.provider,
        model: opts.model,
        voice: opts.voice,
        app: opts.app,
      });
      if (this.closed) return;

      if (session.transport === "webrtc") {
        await this.connectCodexWebRtc(session, opts);
      } else if (session.provider === "gemini") {
        await this.connectGeminiWebSocket(session, opts);
      } else {
        await this.connectGrokWebSocket(session, opts);
      }
    } catch (err) {
      if (this.closed) return;
      const message = err instanceof Error ? err.message : "Failed to connect voice session";
      this.callbacks.onError(message);
      this.callbacks.onStateChange("error");
      this.cleanupTransport();
    }
  }

  injectContextUpdate(text: string): void {
    if (!text.trim() || this.closed) return;
    if (this.activeProvider === "gemini" && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          clientContent: {
            turns: [{ role: "user", parts: [{ text }] }],
            turnComplete: true,
          },
        }),
      );
      this.callbacks.onStateChange("thinking");
      return;
    }

    const payloadCreate = JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    const payloadRespond = JSON.stringify({ type: "response.create" });

    if (this.dc?.readyState === "open") {
      this.dc.send(payloadCreate);
      this.dc.send(payloadRespond);
      this.callbacks.onStateChange("thinking");
    } else if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(payloadCreate);
      this.ws.send(payloadRespond);
      this.callbacks.onStateChange("thinking");
    }
  }

  private commitTurn(): void {
    if (this.activeProvider === "gemini" && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      this.callbacks.onStateChange("thinking");
      return;
    }
    const commitMsg = JSON.stringify({ type: "input_audio_buffer.commit" });
    const respMsg = JSON.stringify({ type: "response.create" });
    if (this.dc?.readyState === "open") {
      this.dc.send(commitMsg);
      this.dc.send(respMsg);
      this.callbacks.onStateChange("thinking");
    } else if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(commitMsg);
      this.ws.send(respMsg);
      this.callbacks.onStateChange("thinking");
    }
  }

  disconnect(): void {
    this.closed = true;
    this.cleanupTransport();
    this.cleanupAudio();
    this.activeProvider = null;
    this.callbacks.onAnalysersReady(null, null);
    this.callbacks.onStateChange("idle");
  }

  private cleanupTransport(): void {
    if (this.speakingResetTimer !== null) {
      window.clearTimeout(this.speakingResetTimer);
      this.speakingResetTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
    if (this.dc) {
      try {
        this.dc.close();
      } catch {
        // ignore
      }
      this.dc = null;
    }
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }
    if (this.remoteAudioEl) {
      this.remoteAudioEl.srcObject = null;
      this.remoteAudioEl = null;
    }
  }

  private cleanupAudio(): void {
    if (this.processorNode) {
      try {
        this.processorNode.disconnect();
      } catch {
        // ignore
      }
      this.processorNode = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) track.stop();
      this.micStream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
    this.outputAnalyser = null;
    this.nextPlayTime = 0;
  }

  private async setupAudio(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Microphone access is not available in this browser context");
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.micStream = stream;
    this.syncTrackEnabled();

    const AudioContextCtor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioContextCtor();
    this.audioCtx = ctx;
    if (ctx.state === "suspended") await ctx.resume();

    const inputAnalyser = ctx.createAnalyser();
    inputAnalyser.fftSize = 256;
    inputAnalyser.smoothingTimeConstant = 0.78;

    const outputAnalyser = ctx.createAnalyser();
    outputAnalyser.fftSize = 256;
    outputAnalyser.smoothingTimeConstant = 0.75;
    outputAnalyser.connect(ctx.destination);

    const micSource = ctx.createMediaStreamSource(stream);
    micSource.connect(inputAnalyser);

    this.outputAnalyser = outputAnalyser;
    this.callbacks.onAnalysersReady(inputAnalyser, outputAnalyser);
  }

  private startPcmMicStream(targetRate: number, onChunk: (pcm16Base64: string) => void): void {
    if (!this.audioCtx || !this.micStream) return;
    const source = this.audioCtx.createMediaStreamSource(this.micStream);
    const processor = this.audioCtx.createScriptProcessor(4096, 1, 1);
    const sampleRate = this.audioCtx.sampleRate;
    processor.onaudioprocess = (ev) => {
      if (this.closed || !this.canTransmitMic()) return;
      const input = ev.inputBuffer.getChannelData(0);
      const resampled = downsample(input, sampleRate, targetRate);
      onChunk(float32ToPcm16Base64(resampled));
    };
    source.connect(processor);
    // Keep node alive without echoing mic to speakers
    const silentGain = this.audioCtx.createGain();
    silentGain.gain.value = 0;
    processor.connect(silentGain);
    silentGain.connect(this.audioCtx.destination);
    this.processorNode = processor;
  }

  private playPcm16Chunk(base64Audio: string, sampleRate: number): void {
    if (!this.audioCtx || !this.outputAnalyser || this.closed) return;
    const samples = base64Pcm16ToFloat32(base64Audio);
    if (samples.length === 0) return;

    const audioBuffer = this.audioCtx.createBuffer(1, samples.length, sampleRate);
    audioBuffer.copyToChannel(samples, 0);

    const source = this.audioCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.outputAnalyser);

    const now = this.audioCtx.currentTime;
    const startAt = Math.max(now + 0.02, this.nextPlayTime);
    source.start(startAt);
    this.nextPlayTime = startAt + audioBuffer.duration;

    this.callbacks.onStateChange("speaking");
    if (this.speakingResetTimer !== null) window.clearTimeout(this.speakingResetTimer);
    const remainingMs = Math.max(250, Math.round((this.nextPlayTime - now) * 1000) + 180);
    this.speakingResetTimer = window.setTimeout(() => {
      if (!this.closed) this.callbacks.onStateChange("listening");
    }, remainingMs);
  }

  private async connectGrokWebSocket(session: VoiceSessionInfo, opts: VoiceConnectOptions): Promise<void> {
    const wsUrl = `${session.url}?model=${encodeURIComponent(session.model)}`;
    const ws = new WebSocket(wsUrl, ["realtime", `openai-insecure-api-key.${session.token}`]);
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed) return;
      ws.send(
        JSON.stringify({
          type: "session.update",
          session: {
            voice: session.voice,
            instructions: opts.instructions,
            modalities: ["audio", "text"],
            input_audio_format: "pcm16",
            output_audio_format: "pcm16",
            turn_detection: opts.micMode === "open" ? { type: "server_vad" } : null,
            tools: [{ type: "function", ...SEND_TO_THREAD_TOOL }],
          },
        }),
      );
      this.startPcmMicStream(24_000, (audio) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
        }
      });
      this.callbacks.onStateChange("listening");
    };

    ws.onmessage = (event) => {
      if (this.closed) return;
      if (typeof event.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleRealtimeJsonEvent(msg, (payload) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
      });
    };

    ws.onerror = () => {
      if (this.closed) return;
      this.callbacks.onError("Grok Realtime WebSocket connection failed");
      this.callbacks.onStateChange("error");
    };

    ws.onclose = () => {
      if (!this.closed) this.callbacks.onStateChange("idle");
    };
  }

  private async connectGeminiWebSocket(session: VoiceSessionInfo, opts: VoiceConnectOptions): Promise<void> {
    const wsUrl = `${session.url}?key=${encodeURIComponent(session.token)}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.closed) return;
      ws.send(
        JSON.stringify({
          setup: {
            model: session.model,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: session.voice },
                },
              },
            },
            systemInstruction: {
              parts: [{ text: opts.instructions }],
            },
            tools: [{ functionDeclarations: [SEND_TO_THREAD_TOOL] }],
          },
        }),
      );
      this.startPcmMicStream(16_000, (data) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              realtimeInput: {
                mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data }],
              },
            }),
          );
        }
      });
      this.callbacks.onStateChange("listening");
    };

    ws.onmessage = async (event) => {
      if (this.closed) return;
      const text = typeof event.data === "string" ? event.data : await (event.data as Blob).text().catch(() => "");
      if (!text) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      const serverContent = msg.serverContent as Record<string, unknown> | undefined;
      if (serverContent) {
        const modelTurn = serverContent.modelTurn as { parts?: Array<Record<string, unknown>> } | undefined;
        if (Array.isArray(modelTurn?.parts)) {
          for (const part of modelTurn.parts) {
            const inline = part.inlineData as { mimeType?: string; data?: string } | undefined;
            if (inline?.data && inline.mimeType?.startsWith("audio/pcm")) {
              this.playPcm16Chunk(inline.data, 24_000);
            }
            if (typeof part.text === "string" && part.text.trim()) {
              this.assistantDraft += part.text;
              this.callbacks.onAssistantTranscript(this.assistantDraft, false);
            }
          }
        }
        const outputTranscript = (serverContent.outputTranscription as { text?: string } | undefined)?.text;
        if (typeof outputTranscript === "string" && outputTranscript.trim()) {
          this.assistantDraft += outputTranscript;
          this.callbacks.onAssistantTranscript(this.assistantDraft, false);
        }
        const inputTranscript = (serverContent.inputTranscription as { text?: string } | undefined)?.text;
        if (typeof inputTranscript === "string" && inputTranscript.trim()) {
          this.callbacks.onUserTranscript(inputTranscript.trim());
        }
        if (serverContent.turnComplete && this.assistantDraft.trim()) {
          this.callbacks.onAssistantTranscript(this.assistantDraft.trim(), true);
          this.assistantDraft = "";
        }
      }

      const toolCall = msg.toolCall as { functionCalls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }> } | undefined;
      if (Array.isArray(toolCall?.functionCalls)) {
        for (const call of toolCall.functionCalls) {
          if (call.name === "send_to_thread" && typeof call.args?.text === "string") {
            const res = await this.callbacks.onToolSendToThread(call.args.text);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  toolResponse: {
                    functionResponses: [
                      {
                        id: call.id,
                        name: call.name,
                        response: { ok: res.ok, detail: res.detail ?? (res.ok ? "Sent to T3 thread" : "Failed") },
                      },
                    ],
                  },
                }),
              );
            }
          }
        }
      }
    };

    ws.onerror = () => {
      if (this.closed) return;
      this.callbacks.onError("Gemini Live WebSocket connection failed");
      this.callbacks.onStateChange("error");
    };

    ws.onclose = () => {
      if (!this.closed) this.callbacks.onStateChange("idle");
    };
  }

  private async connectCodexWebRtc(session: VoiceSessionInfo, opts: VoiceConnectOptions): Promise<void> {
    const pc = new RTCPeerConnection();
    this.pc = pc;

    if (this.micStream) {
      for (const track of this.micStream.getAudioTracks()) {
        pc.addTrack(track, this.micStream);
      }
    }

    pc.ontrack = (ev) => {
      const stream = ev.streams[0];
      if (!stream || !this.audioCtx || !this.outputAnalyser) return;
      const audioEl = new Audio();
      audioEl.autoplay = true;
      audioEl.muted = true;
      audioEl.srcObject = stream;
      audioEl.play().catch(() => undefined);
      this.remoteAudioEl = audioEl;

      const remoteSource = this.audioCtx.createMediaStreamSource(stream);
      remoteSource.connect(this.outputAnalyser);
    };

    const dc = pc.createDataChannel("oai-events");
    this.dc = dc;

    dc.onopen = () => {
      if (this.closed) return;
      dc.send(
        JSON.stringify({
          type: "session.update",
          session: {
            voice: session.voice,
            instructions: opts.instructions,
            turn_detection: opts.micMode === "open" ? { type: "server_vad" } : null,
            tools: [{ type: "function", ...SEND_TO_THREAD_TOOL }],
          },
        }),
      );
      this.callbacks.onStateChange("listening");
    };

    dc.onmessage = (ev) => {
      if (this.closed || typeof ev.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleRealtimeJsonEvent(msg, (payload) => {
        if (dc.readyState === "open") dc.send(JSON.stringify(payload));
      });
    };

    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        this.callbacks.onError("Codex Realtime WebRTC connection dropped");
        this.callbacks.onStateChange("error");
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const localSdp = pc.localDescription?.sdp ?? offer.sdp ?? "";

    const answer = await api.exchangeVoiceCodexOffer({
      sdp: localSdp,
      model: session.model,
      voice: session.voice,
      app: session.app,
    });
    if (this.closed) return;
    await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
  }

  private handleRealtimeJsonEvent(
    msg: Record<string, unknown>,
    send: (payload: Record<string, unknown>) => void,
  ): void {
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "input_audio_buffer.speech_started") {
      this.callbacks.onStateChange("listening");
    } else if (type === "input_audio_buffer.speech_stopped" || type === "response.created") {
      this.callbacks.onStateChange("thinking");
    } else if (type === "response.audio.delta" && typeof msg.delta === "string") {
      this.playPcm16Chunk(msg.delta, 24_000);
    } else if (type === "response.audio_transcript.delta" && typeof msg.delta === "string") {
      this.assistantDraft += msg.delta;
      this.callbacks.onAssistantTranscript(this.assistantDraft, false);
    } else if (type === "response.audio_transcript.done") {
      const finalText = typeof msg.transcript === "string" ? msg.transcript : this.assistantDraft;
      if (finalText.trim()) this.callbacks.onAssistantTranscript(finalText.trim(), true);
      this.assistantDraft = "";
      this.callbacks.onStateChange("listening");
    } else if (type === "conversation.item.input_audio_transcription.completed" && typeof msg.transcript === "string") {
      if (msg.transcript.trim()) this.callbacks.onUserTranscript(msg.transcript.trim());
    } else if (type === "response.function_call_arguments.done" && msg.name === "send_to_thread") {
      const callId = typeof msg.call_id === "string" ? msg.call_id : "";
      let parsedText = "";
      try {
        const parsed = JSON.parse(typeof msg.arguments === "string" ? msg.arguments : "{}") as { text?: unknown };
        if (typeof parsed.text === "string") parsedText = parsed.text;
      } catch {
        // ignore malformed JSON
      }
      if (parsedText.trim()) {
        this.callbacks.onToolSendToThread(parsedText.trim()).then((res) => {
          if (this.closed) return;
          send({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: callId,
              output: JSON.stringify({ ok: res.ok, detail: res.detail ?? (res.ok ? "Sent to T3 thread" : "Failed") }),
            },
          });
          send({ type: "response.create" });
        });
      }
    } else if (type === "error") {
      const errObj = msg.error as { message?: unknown } | undefined;
      const errText = typeof errObj?.message === "string" ? errObj.message : "Voice provider returned an error";
      this.callbacks.onError(errText);
      this.callbacks.onStateChange("error");
    }
  }
}
