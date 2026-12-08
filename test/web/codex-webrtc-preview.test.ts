import { describe, expect, test } from "bun:test";
import {
  codexPreviewSampleText,
  startCodexWebRtcPreview,
  type PreviewAudioElement,
  type PreviewDataChannel,
  type PreviewPeerConnection,
  type PreviewTrack,
} from "../../apps/web/src/features/voice/codex-webrtc-preview.ts";

class FakeDataChannel implements PreviewDataChannel {
  readonly label: string;
  readyState = "connecting";
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: unknown[] = [];
  closed = false;

  constructor(label: string) {
    this.label = label;
  }

  open(): void {
    this.readyState = "open";
    this.onopen?.();
  }

  emitJson(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.closed = true;
    this.readyState = "closed";
  }
}

class FakeTrack implements PreviewTrack {
  onunmute: (() => void) | null = null;
  stopped = false;
  stop(): void {
    this.stopped = true;
  }
}

class FakeAudioElement implements PreviewAudioElement {
  autoplay = false;
  srcObject: unknown = null;
  played = false;
  paused = false;
  onplaying: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;

  play(): Promise<void> {
    this.played = true;
    return Promise.resolve();
  }

  pause(): void {
    this.paused = true;
  }
}

class FakePeerConnection extends EventTarget implements PreviewPeerConnection {
  iceGatheringState = "complete";
  connectionState = "new";
  localDescription: { type?: string; sdp?: string } | null = null;
  remoteDescription: { type: "answer"; sdp: string } | null = null;
  ontrack: ((ev: { streams?: readonly unknown[]; track?: PreviewTrack }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  readonly transceivers: Array<{ kind: string; init?: { direction?: string } }> = [];
  readonly channels: FakeDataChannel[] = [];
  private readonly activeListeners = new Map<string, Set<unknown>>();
  closed = false;
  onRemoteDescriptionSet?: () => void;

  override addEventListener(
    type: string,
    listener: Parameters<EventTarget["addEventListener"]>[1],
    options?: Parameters<EventTarget["addEventListener"]>[2],
  ): void {
    super.addEventListener(type, listener, options);
    if (listener) {
      let set = this.activeListeners.get(type);
      if (!set) {
        set = new Set();
        this.activeListeners.set(type, set);
      }
      set.add(listener);
    }
  }

  override removeEventListener(
    type: string,
    listener: Parameters<EventTarget["removeEventListener"]>[1],
    options?: Parameters<EventTarget["removeEventListener"]>[2],
  ): void {
    super.removeEventListener(type, listener, options);
    if (listener) {
      this.activeListeners.get(type)?.delete(listener);
    }
  }

  listenerCount(type: string): number {
    return this.activeListeners.get(type)?.size ?? 0;
  }

  addTransceiver(kind: string, init?: { direction?: string }): Record<string, unknown> {
    this.transceivers.push({ kind, init });
    return {};
  }

  createDataChannel(label: string): FakeDataChannel {
    const ch = new FakeDataChannel(label);
    this.channels.push(ch);
    return ch;
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=recvonly\r\n" };
  }

  async setLocalDescription(desc: { type?: string; sdp?: string }): Promise<void> {
    this.localDescription = desc;
  }

  async setRemoteDescription(desc: { type: "answer"; sdp: string }): Promise<void> {
    this.remoteDescription = desc;
    this.onRemoteDescriptionSet?.();
  }

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

describe("Codex WebRTC voice preview", () => {
  test("creates receive-only transceiver (no mic), exchanges SDP, plays remote track, and cleans up on output_audio_buffer.stopped", async () => {
    const fakePc = new FakePeerConnection();
    const fakeAudio = new FakeAudioElement();
    const fakeTrack = new FakeTrack();
    const fakeStream = { id: "remote-stream" };
    const offerRequests: Array<{ sdp: string; model?: string; voice?: string; app?: string }> = [];
    let playingCount = 0;

    fakePc.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        fakePc.ontrack?.({ streams: [fakeStream], track: fakeTrack });
        const dc = fakePc.channels[0]!;
        dc.open();
        dc.emitJson({ type: "output_audio_buffer.started" });
        dc.emitJson({ type: "response.done", response: { status: "completed" } });
        dc.emitJson({ type: "output_audio_buffer.stopped" });
      });
    };

    const handle = startCodexWebRtcPreview({
      voice: "cedar",
      model: "gpt-realtime-1.5",
      app: "agents-codex",
      createPeerConnection: () => fakePc,
      createAudioElement: () => fakeAudio,
      onPlaying: () => {
        playingCount += 1;
      },
      exchangeOffer: async (body) => {
        offerRequests.push(body);
        return { sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n" };
      },
    });

    await handle.done;

    // Receive-only audio transceiver, zero microphone capture
    expect(fakePc.transceivers).toEqual([{ kind: "audio", init: { direction: "recvonly" } }]);
    expect(fakePc.channels[0]?.label).toBe("oai-events");

    // SDP exchanged with selected voice, model, and app
    expect(offerRequests).toHaveLength(1);
    expect(offerRequests[0]).toMatchObject({
      model: "gpt-realtime-1.5",
      voice: "cedar",
      app: "agents-codex",
    });
    expect(fakePc.remoteDescription?.type).toBe("answer");

    // Realtime session.update + user prompt + response.create sent on oai-events open
    const sent = fakePc.channels[0]?.sent ?? [];
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({
      type: "session.update",
      session: {
        type: "realtime",
        audio: {
          input: { turn_detection: null },
          output: { voice: "cedar" },
        },
      },
    });
    expect(sent[1]).toMatchObject({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `Please say exactly: "${codexPreviewSampleText("cedar")}"` }],
      },
    });
    expect(sent[2]).toEqual({ type: "response.create" });

    // Remote audio played and everything cleaned up cleanly
    expect(playingCount).toBe(1);
    expect(fakeAudio.played).toBe(true);
    expect(fakeAudio.paused).toBe(true);
    expect(fakeAudio.srcObject).toBeNull();
    expect(fakeTrack.stopped).toBe(true);
    expect(fakePc.channels[0]?.closed).toBe(true);
    expect(fakePc.closed).toBe(true);
  });

  test("auto-closes cleanly after response.done grace timer when output_audio_buffer.stopped is absent", async () => {
    const fakePc = new FakePeerConnection();
    const fakeAudio = new FakeAudioElement();

    fakePc.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        const dc = fakePc.channels[0]!;
        dc.open();
        dc.emitJson({ type: "response.done", response: { status: "completed" } });
      });
    };

    const handle = startCodexWebRtcPreview({
      voice: "alloy",
      doneGraceMs: 25,
      createPeerConnection: () => fakePc,
      createAudioElement: () => fakeAudio,
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });

    await handle.done;
    expect(fakePc.closed).toBe(true);
    expect(fakePc.channels[0]?.closed).toBe(true);
  });

  test("stop() cancels playback and cleans up peer connection, audio element, and remote tracks immediately", async () => {
    const fakePc = new FakePeerConnection();
    const fakeAudio = new FakeAudioElement();
    const fakeTrack = new FakeTrack();

    fakePc.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        fakePc.ontrack?.({ streams: [{ id: "s" }], track: fakeTrack });
        fakePc.channels[0]?.open();
      });
    };

    const handle = startCodexWebRtcPreview({
      voice: "marin",
      timeoutMs: 10_000,
      createPeerConnection: () => fakePc,
      createAudioElement: () => fakeAudio,
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    handle.stop();
    await handle.done;

    expect(fakeAudio.paused).toBe(true);
    expect(fakeAudio.srcObject).toBeNull();
    expect(fakeTrack.stopped).toBe(true);
    expect(fakePc.channels[0]?.closed).toBe(true);
    expect(fakePc.closed).toBe(true);
  });

  test("rejects and cleans up on realtime error event or timeout without audio", async () => {
    const fakePcError = new FakePeerConnection();
    fakePcError.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        const dc = fakePcError.channels[0]!;
        dc.open();
        dc.emitJson({ type: "error", error: { message: "voice unavailable" } });
      });
    };

    const errHandle = startCodexWebRtcPreview({
      voice: "sage",
      createPeerConnection: () => fakePcError,
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });

    await expect(errHandle.done).rejects.toThrow("voice unavailable");
    expect(fakePcError.closed).toBe(true);

    const fakePcTimeout = new FakePeerConnection();
    const timeoutHandle = startCodexWebRtcPreview({
      voice: "verse",
      timeoutMs: 30,
      createPeerConnection: () => fakePcTimeout,
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });

    await expect(timeoutHandle.done).rejects.toThrow(/timed out/);
    expect(fakePcTimeout.closed).toBe(true);
  });

  test("does not mark playing on ontrack alone and rejects on timeout if media never starts", async () => {
    const fakePc = new FakePeerConnection();
    const fakeAudio = new FakeAudioElement();
    const fakeTrack = new FakeTrack();
    let playingCount = 0;

    fakePc.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        // Browsers fire ontrack on setRemoteDescription before ICE/audio starts.
        fakePc.ontrack?.({ streams: [{ id: "remote-stream" }], track: fakeTrack });
      });
    };

    const handle = startCodexWebRtcPreview({
      voice: "coral",
      timeoutMs: 35,
      createPeerConnection: () => fakePc,
      createAudioElement: () => fakeAudio,
      onPlaying: () => {
        playingCount += 1;
      },
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });

    await expect(handle.done).rejects.toThrow(/timed out/);
    expect(playingCount).toBe(0);
    expect(fakeAudio.paused).toBe(true);
    expect(fakeAudio.srcObject).toBeNull();
    expect(fakeTrack.stopped).toBe(true);
    expect(fakePc.closed).toBe(true);
  });

  test("marks playing once when track.onunmute or audio.onplaying fires", async () => {
    const fakePc = new FakePeerConnection();
    const fakeAudio = new FakeAudioElement();
    const fakeTrack = new FakeTrack();
    let playingCount = 0;

    fakePc.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        fakePc.ontrack?.({ streams: [{ id: "remote-stream" }], track: fakeTrack });
        expect(playingCount).toBe(0);
        fakeTrack.onunmute?.();
        fakeAudio.onplaying?.();
        const dc = fakePc.channels[0]!;
        dc.open();
        dc.emitJson({ type: "output_audio_buffer.started" });
        dc.emitJson({ type: "output_audio_buffer.stopped" });
      });
    };

    const handle = startCodexWebRtcPreview({
      voice: "ash",
      createPeerConnection: () => fakePc,
      createAudioElement: () => fakeAudio,
      onPlaying: () => {
        playingCount += 1;
      },
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });

    await handle.done;
    expect(playingCount).toBe(1);
    expect(fakeTrack.onunmute).toBeNull();
    expect(fakeAudio.onplaying).toBeNull();
  });

  test("rejects and cleans up on data channel error, unexpected close, or connectionState disconnected", async () => {
    // 1. Data channel error
    const pcErr = new FakePeerConnection();
    pcErr.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        pcErr.channels[0]?.onerror?.(new Event("error"));
      });
    };
    const errHandle = startCodexWebRtcPreview({
      voice: "echo",
      createPeerConnection: () => pcErr,
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });
    await expect(errHandle.done).rejects.toThrow(/data channel error/);
    expect(pcErr.closed).toBe(true);

    // 2. Data channel unexpected close before completion
    const pcClose = new FakePeerConnection();
    pcClose.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        const dc = pcClose.channels[0]!;
        dc.open();
        dc.onclose?.();
      });
    };
    const closeHandle = startCodexWebRtcPreview({
      voice: "echo",
      createPeerConnection: () => pcClose,
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });
    await expect(closeHandle.done).rejects.toThrow(/data channel closed unexpectedly/);
    expect(pcClose.closed).toBe(true);

    // 3. Peer connection enters disconnected before completion
    const pcDisconnected = new FakePeerConnection();
    pcDisconnected.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        pcDisconnected.connectionState = "disconnected";
        pcDisconnected.onconnectionstatechange?.();
      });
    };
    const discHandle = startCodexWebRtcPreview({
      voice: "echo",
      createPeerConnection: () => pcDisconnected,
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });
    await expect(discHandle.done).rejects.toThrow(/connection disconnected/);
    expect(pcDisconnected.closed).toBe(true);
  });

  test("stop() during ICE gathering cancels ICE wait, removes peer listeners, and skips exchangeOffer", async () => {
    const fakePc = new FakePeerConnection();
    fakePc.iceGatheringState = "gathering";
    let offerCalls = 0;

    const handle = startCodexWebRtcPreview({
      voice: "ballad",
      timeoutMs: 10_000,
      iceGatherTimeoutMs: 10_000,
      createPeerConnection: () => fakePc,
      exchangeOffer: async () => {
        offerCalls += 1;
        return { sdp: "v=0\r\n" };
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(fakePc.listenerCount("icegatheringstatechange")).toBe(1);
    expect(fakePc.listenerCount("icecandidate")).toBe(1);

    const startedAt = Date.now();
    handle.stop();
    await handle.done;

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(fakePc.listenerCount("icegatheringstatechange")).toBe(0);
    expect(fakePc.listenerCount("icecandidate")).toBe(0);
    expect(fakePc.closed).toBe(true);
    expect(offerCalls).toBe(0);
  });

  test("stop() aborts an in-flight exchangeOffer signal", async () => {
    const fakePc = new FakePeerConnection();
    let capturedSignal: AbortSignal | undefined;

    const handle = startCodexWebRtcPreview({
      voice: "shimmer",
      timeoutMs: 10_000,
      createPeerConnection: () => fakePc,
      exchangeOffer: (_body, signal) =>
        new Promise((_resolve, reject) => {
          capturedSignal = signal;
          signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    handle.stop();
    await handle.done;

    expect(capturedSignal?.aborted).toBe(true);
    expect(fakePc.closed).toBe(true);
  });

  test("cleans up previous audio element on duplicate ontrack and rejects cleanly if ontrack throws", async () => {
    const fakePc = new FakePeerConnection();
    const createdAudios: FakeAudioElement[] = [];

    fakePc.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        const stream1 = { id: "s1" };
        const stream2 = { id: "s2" };
        fakePc.ontrack?.({ streams: [stream1], track: new FakeTrack() });
        fakePc.ontrack?.({ streams: [stream1], track: new FakeTrack() }); // exact same stream ignored
        fakePc.ontrack?.({ streams: [stream2], track: new FakeTrack() }); // different stream replaces & disposes first
        const dc = fakePc.channels[0]!;
        dc.open();
        dc.emitJson({ type: "output_audio_buffer.started" });
        dc.emitJson({ type: "output_audio_buffer.stopped" });
      });
    };

    const handle = startCodexWebRtcPreview({
      voice: "marin",
      createPeerConnection: () => fakePc,
      createAudioElement: () => {
        const el = new FakeAudioElement();
        createdAudios.push(el);
        return el;
      },
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });

    await handle.done;
    expect(createdAudios).toHaveLength(2);
    expect(createdAudios[0]?.paused).toBe(true);
    expect(createdAudios[0]?.srcObject).toBeNull();
    expect(createdAudios[1]?.paused).toBe(true);
    expect(createdAudios[1]?.srcObject).toBeNull();

    // If createAudioElement throws inside ontrack, handle.done rejects cleanly.
    const pcThrow = new FakePeerConnection();
    pcThrow.onRemoteDescriptionSet = () => {
      queueMicrotask(() => {
        pcThrow.ontrack?.({ streams: [{ id: "s" }], track: new FakeTrack() });
      });
    };
    const throwHandle = startCodexWebRtcPreview({
      voice: "marin",
      createPeerConnection: () => pcThrow,
      createAudioElement: () => {
        throw new Error("Audio element unavailable");
      },
      exchangeOffer: async () => ({ sdp: "v=0\r\n" }),
    });

    await expect(throwHandle.done).rejects.toThrow("Audio element unavailable");
    expect(pcThrow.closed).toBe(true);
  });
});
