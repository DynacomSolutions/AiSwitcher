import { buildCodexSessionUpdate, normalizeVoiceForProvider } from "./model";

export const CODEX_PREVIEW_DEFAULT_TIMEOUT_MS = 15_000;
export const CODEX_PREVIEW_DONE_GRACE_MS = 2_500;
export const CODEX_PREVIEW_BUFFER_FALLBACK_MS = 4_000;
export const CODEX_PREVIEW_ICE_GATHER_TIMEOUT_MS = 2_000;

const CODEX_PREVIEW_SYSTEM_INSTRUCTION =
  "You are recording a short voice sample. Say the requested sentence naturally, verbatim, and nothing else.";

export function codexPreviewSampleText(voice: string): string {
  const trimmed = voice.trim();
  const displayName = trimmed.length > 0 ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : trimmed;
  return `Hi, I'm ${displayName}. This is how I sound in your voice room.`;
}

export interface PreviewTrack {
  onunmute?: (() => void) | null;
  stop(): void;
}

export interface PreviewAudioElement {
  autoplay: boolean;
  srcObject: unknown;
  onplaying?: (() => void) | null;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  play(): Promise<void> | void;
  pause(): void;
}

export interface PreviewDataChannel {
  readonly label: string;
  readonly readyState: string;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export interface PreviewPeerConnection {
  readonly iceGatheringState: string;
  readonly connectionState: string;
  readonly localDescription: { sdp?: string } | null;
  ontrack: ((ev: { streams?: readonly unknown[]; track?: PreviewTrack }) => void) | null;
  onconnectionstatechange: (() => void) | null;
  addTransceiver?: (kind: string, init?: { direction?: string }) => unknown;
  createDataChannel(label: string): PreviewDataChannel;
  createOffer(): Promise<{ type?: string; sdp?: string }>;
  setLocalDescription(desc: { type?: string; sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { type: "answer"; sdp: string }): Promise<void>;
  addEventListener(type: string, listener: (ev: Event) => void): void;
  removeEventListener(type: string, listener: (ev: Event) => void): void;
  close(): void;
}

export interface CodexWebRtcPreviewOptions {
  voice: string;
  model?: string;
  app?: string;
  exchangeOffer: (
    body: {
      sdp: string;
      model?: string;
      voice?: string;
      app?: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ sdp: string }>;
  onPlaying?: () => void;
  timeoutMs?: number;
  doneGraceMs?: number;
  bufferFallbackMs?: number;
  iceGatherTimeoutMs?: number;
  createPeerConnection?: () => PreviewPeerConnection;
  createAudioElement?: () => PreviewAudioElement;
}

export interface CodexWebRtcPreviewHandle {
  /** Resolves when preview playback finishes or is stopped; rejects on connection or protocol error. */
  done: Promise<void>;
  /** Immediately stops playback and closes the WebRTC connection. */
  stop: () => void;
}

function defaultCreatePeerConnection(): PreviewPeerConnection {
  const Ctor = (globalThis as unknown as { RTCPeerConnection?: new () => PreviewPeerConnection }).RTCPeerConnection;
  if (!Ctor) {
    throw new Error("WebRTC is not supported in this browser.");
  }
  return new Ctor();
}

function defaultCreateAudioElement(): PreviewAudioElement {
  const Ctor = (globalThis as unknown as { Audio?: new () => PreviewAudioElement }).Audio;
  if (!Ctor) {
    throw new Error("Audio playback is not supported in this environment.");
  }
  return new Ctor();
}

function wrapTrackAsMediaStream(track: PreviewTrack): unknown {
  const Ctor = (globalThis as unknown as { MediaStream?: new (tracks: PreviewTrack[]) => unknown }).MediaStream;
  return Ctor ? new Ctor([track]) : null;
}

function extractRealtimeErrorMessage(payload: Record<string, unknown>, fallback: string): string {
  const err = payload.error;
  if (typeof err === "string" && err.trim()) return err.trim().slice(0, 240);
  if (err && typeof err === "object") {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim().slice(0, 240);
  }
  return fallback;
}

function waitForIceGathering(
  pc: PreviewPeerConnection,
  timeoutMs: number,
): { promise: Promise<void>; cancel: () => void } {
  if (pc.iceGatheringState === "complete") {
    return { promise: Promise.resolve(), cancel: () => undefined };
  }
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => {
    let settled = false;
    finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onStateChange);
      pc.removeEventListener("icecandidate", onCandidate);
      resolve();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const onCandidate = (ev: Event) => {
      if ((ev as { candidate?: unknown }).candidate === null) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    pc.addEventListener("icegatheringstatechange", onStateChange);
    pc.addEventListener("icecandidate", onCandidate);
  });
  return { promise, cancel: finish };
}

function disposeAudioElement(el: PreviewAudioElement): void {
  el.onplaying = null;
  el.onended = null;
  el.onerror = null;
  try {
    el.pause();
  } catch {
    // Ignore pause errors in headless environments.
  }
  el.srcObject = null;
}

/**
 * Plays a short receive-only Codex Realtime voice preview over WebRTC via
 * `POST /api/voice/codex/offer`. Requires no microphone permission.
 */
export function startCodexWebRtcPreview(opts: CodexWebRtcPreviewOptions): CodexWebRtcPreviewHandle {
  const canonicalVoice = normalizeVoiceForProvider("codex", opts.voice);
  const model = opts.model?.trim() || "gpt-realtime-1.5";
  const timeoutMs = opts.timeoutMs ?? CODEX_PREVIEW_DEFAULT_TIMEOUT_MS;
  const doneGraceMs = opts.doneGraceMs ?? CODEX_PREVIEW_DONE_GRACE_MS;
  const bufferFallbackMs = opts.bufferFallbackMs ?? CODEX_PREVIEW_BUFFER_FALLBACK_MS;
  const iceGatherTimeoutMs = opts.iceGatherTimeoutMs ?? CODEX_PREVIEW_ICE_GATHER_TIMEOUT_MS;
  const sampleText = codexPreviewSampleText(canonicalVoice);

  let settled = false;
  let playing = false;
  let outputBufferStarted = false;
  let pc: PreviewPeerConnection | null = null;
  let dc: PreviewDataChannel | null = null;
  let audioEl: PreviewAudioElement | null = null;
  let remoteTracks: PreviewTrack[] = [];
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelIceGathering: (() => void) | null = null;
  const offerAbortController = new AbortController();

  let resolveDone!: () => void;
  let rejectDone!: (err: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const cleanup = () => {
    if (cancelIceGathering) {
      cancelIceGathering();
      cancelIceGathering = null;
    }
    if (!offerAbortController.signal.aborted) {
      offerAbortController.abort();
    }
    if (hardTimer !== undefined) {
      clearTimeout(hardTimer);
      hardTimer = undefined;
    }
    if (doneTimer !== undefined) {
      clearTimeout(doneTimer);
      doneTimer = undefined;
    }
    if (dc) {
      dc.onopen = null;
      dc.onmessage = null;
      dc.onerror = null;
      dc.onclose = null;
      try {
        dc.close();
      } catch {
        // Ignore teardown close errors.
      }
      dc = null;
    }
    if (audioEl) {
      disposeAudioElement(audioEl);
      audioEl = null;
    }
    for (const track of remoteTracks) {
      track.onunmute = null;
      try {
        track.stop();
      } catch {
        // Ignore track stop errors.
      }
    }
    remoteTracks = [];
    if (pc) {
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // Ignore close errors during teardown.
      }
      pc = null;
    }
  };

  const finishOk = () => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveDone();
  };

  const finishError = (err: Error) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectDone(err);
  };

  const markPlaying = () => {
    if (settled || playing) return;
    playing = true;
    opts.onPlaying?.();
  };

  const stop = () => {
    finishOk();
  };

  hardTimer = setTimeout(() => {
    if (playing) {
      finishOk();
      return;
    }
    finishError(new Error(`Codex voice preview timed out for ${canonicalVoice}.`));
  }, timeoutMs);

  void (async () => {
    try {
      const peer = opts.createPeerConnection ? opts.createPeerConnection() : defaultCreatePeerConnection();
      if (settled) {
        try {
          peer.close();
        } catch {
          // Ignore close errors.
        }
        return;
      }
      pc = peer;

      // Receive-only audio transceiver: requests remote audio without microphone capture.
      if (typeof peer.addTransceiver === "function") {
        peer.addTransceiver("audio", { direction: "recvonly" });
      }

      peer.ontrack = (ev) => {
        if (settled) return;
        try {
          if (ev.track) {
            remoteTracks.push(ev.track);
            ev.track.onunmute = () => {
              markPlaying();
            };
          }
          const stream = ev.streams?.[0] ?? (ev.track ? wrapTrackAsMediaStream(ev.track) : null);
          if (!stream) return;
          if (audioEl) {
            if (audioEl.srcObject === stream) return;
            disposeAudioElement(audioEl);
            audioEl = null;
          }
          const audio = opts.createAudioElement ? opts.createAudioElement() : defaultCreateAudioElement();
          audio.autoplay = true;
          audio.srcObject = stream;
          audio.onplaying = () => {
            markPlaying();
          };
          audioEl = audio;
          try {
            const playResult = audio.play();
            if (playResult && typeof playResult.catch === "function") {
              void playResult.catch(() => undefined);
            }
          } catch {
            // Ignore autoplay promise failures during teardown.
          }
        } catch (err) {
          finishError(err instanceof Error ? err : new Error(`Codex voice preview track error for ${canonicalVoice}.`));
        }
      };

      peer.onconnectionstatechange = () => {
        if (settled) return;
        if (peer.connectionState === "failed" || peer.connectionState === "disconnected") {
          finishError(new Error(`Codex voice preview connection ${peer.connectionState} for ${canonicalVoice}.`));
        }
      };

      const channel = peer.createDataChannel("oai-events");
      dc = channel;

      channel.onerror = () => {
        if (settled) return;
        finishError(new Error(`Codex voice preview data channel error for ${canonicalVoice}.`));
      };

      channel.onclose = () => {
        if (settled) return;
        finishError(new Error(`Codex voice preview data channel closed unexpectedly for ${canonicalVoice}.`));
      };

      channel.onopen = () => {
        if (settled) return;
        try {
          channel.send(
            JSON.stringify(
              buildCodexSessionUpdate({
                voice: canonicalVoice,
                instructions: CODEX_PREVIEW_SYSTEM_INSTRUCTION,
                turnDetection: null,
              }),
            ),
          );
          channel.send(
            JSON.stringify({
              type: "conversation.item.create",
              item: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: `Please say exactly: "${sampleText}"` }],
              },
            }),
          );
          channel.send(JSON.stringify({ type: "response.create" }));
        } catch (err) {
          finishError(err instanceof Error ? err : new Error("Failed to send Codex preview prompt."));
        }
      };

      channel.onmessage = (ev) => {
        if (settled || typeof ev.data !== "string") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof msg.type === "string" ? msg.type : "";
        if (type === "error") {
          finishError(new Error(extractRealtimeErrorMessage(msg, `Codex voice preview failed for ${canonicalVoice}.`)));
          return;
        }
        if (type === "output_audio_buffer.started") {
          outputBufferStarted = true;
          markPlaying();
          return;
        }
        if (type === "output_audio_buffer.stopped") {
          finishOk();
          return;
        }
        if (type === "response.done") {
          const response = msg.response as Record<string, unknown> | undefined;
          if (response?.status === "failed") {
            const statusDetails = response.status_details as Record<string, unknown> | undefined;
            finishError(
              new Error(
                extractRealtimeErrorMessage(
                  statusDetails ?? response,
                  `Codex voice preview failed for ${canonicalVoice}.`,
                ),
              ),
            );
            return;
          }
          if (doneTimer === undefined) {
            const grace = outputBufferStarted ? bufferFallbackMs : doneGraceMs;
            doneTimer = setTimeout(() => {
              finishOk();
            }, grace);
          }
        }
      };

      const offer = await peer.createOffer();
      if (settled) return;
      await peer.setLocalDescription(offer);
      if (settled) return;
      const iceWait = waitForIceGathering(peer, iceGatherTimeoutMs);
      cancelIceGathering = iceWait.cancel;
      try {
        await iceWait.promise;
      } finally {
        cancelIceGathering = null;
      }
      if (settled) return;

      const localSdp = peer.localDescription?.sdp ?? offer.sdp ?? "";
      if (!localSdp.trim()) {
        throw new Error("Could not generate WebRTC offer for Codex voice preview.");
      }

      const answer = await opts.exchangeOffer(
        {
          sdp: localSdp,
          model,
          voice: canonicalVoice,
          ...(opts.app ? { app: opts.app } : {}),
        },
        offerAbortController.signal,
      );
      if (settled) return;
      if (!answer?.sdp?.trim()) {
        throw new Error("Gateway returned an empty WebRTC answer for Codex voice preview.");
      }

      await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    } catch (err) {
      finishError(err instanceof Error ? err : new Error(`Codex voice preview failed for ${canonicalVoice}.`));
    }
  })();

  return { done, stop };
}
