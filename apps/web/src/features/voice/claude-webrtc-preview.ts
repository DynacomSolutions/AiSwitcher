import type { VoiceSessionInfo } from "../../types/api";
import type { PreviewAudioElement, PreviewPeerConnection, PreviewTrack } from "./codex-webrtc-preview";
import { buildClaudeAgentHello, formatClaudeVoiceError, normalizeVoiceForProvider } from "./model";

export const CLAUDE_PREVIEW_DEFAULT_TIMEOUT_MS = 18_000;
export const CLAUDE_PREVIEW_DONE_GRACE_MS = 2_500;
export const CLAUDE_PREVIEW_ICE_GATHER_TIMEOUT_MS = 2_000;
export const CLAUDE_PREVIEW_CONFIGURE_FALLBACK_MS = 1_500;
export const CLAUDE_PREVIEW_OFFER_FALLBACK_MS = 2_000;

export function claudePreviewSampleText(voice: string): string {
  const trimmed = voice.trim();
  const displayName = trimmed.length > 0 ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : trimmed;
  return `Hi, I'm ${displayName}. This is how I sound in your voice room.`;
}

function claudePreviewSystemInstruction(sampleText: string): string {
  return `You are recording a short voice sample. Say the requested sentence naturally, verbatim, and nothing else: "${sampleText}"`;
}

export interface PreviewWebSocket {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface ClaudeWebRtcPreviewOptions {
  voice: string;
  model?: string;
  app?: string;
  createSession: (
    body: {
      provider: "claude";
      model?: string;
      voice?: string;
      app?: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ session: VoiceSessionInfo }>;
  onPlaying?: () => void;
  timeoutMs?: number;
  doneGraceMs?: number;
  iceGatherTimeoutMs?: number;
  configureFallbackMs?: number;
  offerFallbackMs?: number;
  createPeerConnection?: () => PreviewPeerConnection;
  createAudioElement?: () => PreviewAudioElement;
  createWebSocket?: (url: string, protocols?: string | string[]) => PreviewWebSocket;
}

export interface ClaudeWebRtcPreviewHandle {
  /** Resolves when preview playback finishes or is stopped; rejects on connection or protocol error. */
  done: Promise<void>;
  /** Immediately stops playback and closes the WebSocket and WebRTC connection. */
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

function defaultCreateWebSocket(url: string, protocols?: string | string[]): PreviewWebSocket {
  const Ctor = (
    globalThis as unknown as {
      WebSocket?: new (url: string, protocols?: string | string[]) => PreviewWebSocket;
    }
  ).WebSocket;
  if (!Ctor) {
    throw new Error("WebSocket is not supported in this browser.");
  }
  return protocols ? new Ctor(url, protocols) : new Ctor(url);
}

function wrapTrackAsMediaStream(track: PreviewTrack): unknown {
  const Ctor = (globalThis as unknown as { MediaStream?: new (tracks: PreviewTrack[]) => unknown }).MediaStream;
  return Ctor ? new Ctor([track]) : null;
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

function buildClaudePreviewWsUrl(remoteUrl: string, voice: string, model: string): string {
  const wsUrl = new URL(remoteUrl);
  const setQueryIfMissing = (key: string, value: string): void => {
    if (!wsUrl.searchParams.has(key)) {
      wsUrl.searchParams.set(key, value);
    }
  };
  let timezone = "UTC";
  try {
    const resolvedTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof resolvedTz === "string" && resolvedTz.trim().length > 0) {
      timezone = resolvedTz.trim();
    }
  } catch {
    timezone = "UTC";
  }
  setQueryIfMissing("input_encoding", "linear16");
  setQueryIfMissing("input_sample_rate", "16000");
  setQueryIfMissing("input_channels", "1");
  setQueryIfMissing("output_format", "opus_48000_32");
  setQueryIfMissing("timezone", timezone);
  setQueryIfMissing("tts_speed", "1.00");
  setQueryIfMissing("server_interrupt_enabled", "false");
  setQueryIfMissing("client_aec", "true");
  setQueryIfMissing("connect_reason", "initial");
  setQueryIfMissing("voice", voice);
  setQueryIfMissing("capabilities", "session_configuration,history_records,webrtc_media");
  const requestedModel = model.trim();
  if (requestedModel && requestedModel !== "claude-voice") {
    setQueryIfMissing("model", requestedModel);
  }
  return wsUrl.toString();
}

/**
 * Plays a short receive-only Claude Voice preview over WebSocket + WebRTC via
 * `POST /api/voice/session`. Requires no microphone permission.
 */
export function startClaudeWebRtcPreview(opts: ClaudeWebRtcPreviewOptions): ClaudeWebRtcPreviewHandle {
  const canonicalVoice = normalizeVoiceForProvider("claude", opts.voice) || "buttery";
  const model = opts.model?.trim() || "claude-voice";
  const timeoutMs = opts.timeoutMs ?? CLAUDE_PREVIEW_DEFAULT_TIMEOUT_MS;
  const doneGraceMs = opts.doneGraceMs ?? CLAUDE_PREVIEW_DONE_GRACE_MS;
  const iceGatherTimeoutMs = opts.iceGatherTimeoutMs ?? CLAUDE_PREVIEW_ICE_GATHER_TIMEOUT_MS;
  const configureFallbackMs = opts.configureFallbackMs ?? CLAUDE_PREVIEW_CONFIGURE_FALLBACK_MS;
  const offerFallbackMs = opts.offerFallbackMs ?? CLAUDE_PREVIEW_OFFER_FALLBACK_MS;
  const sampleText = claudePreviewSampleText(canonicalVoice);
  const systemInstruction = claudePreviewSystemInstruction(sampleText);

  let settled = false;
  let playing = false;
  let offerSent = false;
  let pc: PreviewPeerConnection | null = null;
  let ws: PreviewWebSocket | null = null;
  let audioEl: PreviewAudioElement | null = null;
  let remoteTracks: PreviewTrack[] = [];
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let doneTimer: ReturnType<typeof setTimeout> | undefined;
  let offerFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelIceGathering: (() => void) | null = null;
  const sessionAbortController = new AbortController();

  let resolveDone!: () => void;
  let rejectDone!: (err: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const clearOfferFallbackTimer = () => {
    if (offerFallbackTimer !== undefined) {
      clearTimeout(offerFallbackTimer);
      offerFallbackTimer = undefined;
    }
  };

  const sendJson = (socket: PreviewWebSocket | null, payload: Record<string, unknown>): boolean => {
    if (!socket || socket.readyState !== 1) return false;
    socket.send(JSON.stringify(payload));
    return true;
  };

  const cleanup = () => {
    clearOfferFallbackTimer();
    if (cancelIceGathering) {
      cancelIceGathering();
      cancelIceGathering = null;
    }
    if (!sessionAbortController.signal.aborted) {
      sessionAbortController.abort();
    }
    if (hardTimer !== undefined) {
      clearTimeout(hardTimer);
      hardTimer = undefined;
    }
    if (doneTimer !== undefined) {
      clearTimeout(doneTimer);
      doneTimer = undefined;
    }
    if (ws) {
      const deadWs = ws;
      ws = null;
      deadWs.onopen = null;
      deadWs.onmessage = null;
      deadWs.onerror = null;
      deadWs.onclose = null;
      try {
        if (deadWs.readyState === 1) {
          deadWs.send(JSON.stringify({ type: "close_stream" }));
        }
      } catch {
        // Ignore close_stream send errors during teardown.
      }
      try {
        deadWs.close();
      } catch {
        // Ignore WebSocket close errors during teardown.
      }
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
    finishError(new Error(`Claude voice preview timed out for ${canonicalVoice}.`));
  }, timeoutMs);

  void (async () => {
    try {
      const { session: remoteSession } = await opts.createSession(
        {
          provider: "claude",
          model,
          voice: canonicalVoice,
          ...(opts.app ? { app: opts.app } : {}),
        },
        sessionAbortController.signal,
      );
      if (settled) return;
      if (!remoteSession?.url?.trim()) {
        throw new Error("Gateway returned an empty WebSocket URL for Claude voice preview.");
      }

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
          finishError(err instanceof Error ? err : new Error(`Claude voice preview track error for ${canonicalVoice}.`));
        }
      };

      peer.onconnectionstatechange = () => {
        if (settled) return;
        if (peer.connectionState === "failed" || peer.connectionState === "disconnected") {
          finishError(new Error(`Claude voice preview connection ${peer.connectionState} for ${canonicalVoice}.`));
        }
      };

      const wsUrl = buildClaudePreviewWsUrl(remoteSession.url, canonicalVoice, model);
      const protocols = remoteSession.token ? [`claude-client-secret.${remoteSession.token}`] : undefined;
      const socket = opts.createWebSocket
        ? opts.createWebSocket(wsUrl, protocols)
        : defaultCreateWebSocket(wsUrl, protocols);
      if (settled) {
        try {
          socket.close();
        } catch {
          // Ignore close errors.
        }
        return;
      }
      ws = socket;

      const sendMediaOffer = async (): Promise<void> => {
        if (offerSent || settled || pc !== peer || ws !== socket) return;
        offerSent = true;
        clearOfferFallbackTimer();
        try {
          const offer = await peer.createOffer();
          if (settled || pc !== peer || ws !== socket) return;
          await peer.setLocalDescription(offer);
          if (settled || pc !== peer || ws !== socket) return;
          const iceWait = waitForIceGathering(peer, iceGatherTimeoutMs);
          cancelIceGathering = iceWait.cancel;
          try {
            await iceWait.promise;
          } finally {
            cancelIceGathering = null;
          }
          if (settled || pc !== peer || ws !== socket) return;
          const localSdp = peer.localDescription?.sdp ?? offer.sdp ?? "";
          if (!localSdp.trim()) {
            throw new Error("Could not generate WebRTC offer for Claude voice preview.");
          }
          sendJson(socket, { type: "media_offer", data: { sdp: localSdp } });
        } catch (err) {
          finishError(err instanceof Error ? err : new Error(`Failed to create Claude voice preview offer.`));
        }
      };

      socket.onopen = () => {
        if (settled || ws !== socket) return;
        if (!offerSent && offerFallbackTimer === undefined) {
          offerFallbackTimer = setTimeout(() => {
            offerFallbackTimer = undefined;
            if (settled || ws !== socket || offerSent) return;
            void sendMediaOffer();
          }, offerFallbackMs);
        }
      };

      socket.onmessage = (ev) => {
        if (settled || ws !== socket || typeof ev.data !== "string") return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof msg.type === "string" ? msg.type : "";
        if (type === "error") {
          finishError(new Error(formatClaudeVoiceError(msg)));
          return;
        }
        if (type === "session_server_initialized") {
          clearOfferFallbackTimer();
          sendJson(socket, {
            type: "session_configure",
            data: { system: systemInstruction, no_tools: true },
          });
          if (!offerSent) {
            offerFallbackTimer = setTimeout(() => {
              offerFallbackTimer = undefined;
              if (settled || ws !== socket || offerSent) return;
              void sendMediaOffer();
            }, configureFallbackMs);
          }
          return;
        }
        if (type === "session_configured") {
          const dataObj =
            msg.data && typeof msg.data === "object" && !Array.isArray(msg.data)
              ? (msg.data as Record<string, unknown>)
              : undefined;
          if (dataObj?.applied === false) {
            clearOfferFallbackTimer();
            const detail =
              typeof dataObj.error === "string" && dataObj.error.trim()
                ? dataObj.error.trim()
                : typeof dataObj.reason === "string" && dataObj.reason.trim()
                  ? dataObj.reason.trim()
                  : "Claude Voice rejected session configuration";
            finishError(new Error(detail));
            return;
          }
          sendJson(socket, { type: "history_replace", data: { records: [] } });
          return;
        }
        if (type === "history_replaced") {
          clearOfferFallbackTimer();
          void sendMediaOffer();
          return;
        }
        if (type === "media_answer") {
          const dataObj =
            msg.data && typeof msg.data === "object" && !Array.isArray(msg.data)
              ? (msg.data as Record<string, unknown>)
              : undefined;
          const answerObj =
            msg.answer && typeof msg.answer === "object" && !Array.isArray(msg.answer)
              ? (msg.answer as Record<string, unknown>)
              : undefined;
          const sdp =
            typeof dataObj?.sdp === "string"
              ? dataObj.sdp
              : typeof msg.sdp === "string"
                ? msg.sdp
                : typeof answerObj?.sdp === "string"
                  ? answerObj.sdp
                  : "";
          if (!sdp.trim()) {
            finishError(new Error("Claude Voice returned an empty WebRTC answer for preview."));
            return;
          }
          void (async () => {
            try {
              await peer.setRemoteDescription({ type: "answer", sdp });
              if (settled || pc !== peer || ws !== socket) return;
              sendJson(socket, buildClaudeAgentHello(systemInstruction));
              sendJson(socket, {
                type: "agent_peer",
                data: {
                  type: "agent.written",
                  text: `Please say exactly: "${sampleText}"`,
                },
              });
            } catch (err) {
              finishError(
                err instanceof Error ? err : new Error("Failed to apply Claude Voice WebRTC answer for preview."),
              );
            }
          })();
          return;
        }
        if (type === "playback_start") {
          markPlaying();
          return;
        }
        if (type === "playback_end" || type === "playback_stop") {
          sendJson(socket, { type: "playback_complete" });
          finishOk();
          return;
        }
        if (type === "text_reply_end") {
          if (doneTimer === undefined) {
            doneTimer = setTimeout(() => {
              finishOk();
            }, doneGraceMs);
          }
        }
      };

      socket.onerror = () => {
        if (settled || ws !== socket) return;
        finishError(new Error(`Claude voice preview WebSocket error for ${canonicalVoice}.`));
      };

      socket.onclose = (ev) => {
        if (settled || ws !== socket) return;
        if (playing) {
          finishOk();
          return;
        }
        const reason = typeof ev.reason === "string" && ev.reason.trim() ? `: ${ev.reason.trim()}` : "";
        finishError(new Error(`Claude voice preview WebSocket closed (${ev.code}${reason}).`));
      };
    } catch (err) {
      finishError(err instanceof Error ? err : new Error(`Claude voice preview failed for ${canonicalVoice}.`));
    }
  })();

  return { done, stop };
}
