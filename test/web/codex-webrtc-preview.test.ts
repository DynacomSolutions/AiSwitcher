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
  closed = false;
  onRemoteDescriptionSet?: () => void;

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
});
