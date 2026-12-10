import { describe, expect, test } from "bun:test";
import {
  base64ByteLength,
  floorChip,
  redactForDebug,
  shouldHandleDebugShortcut,
  STUCK_THINKING_MS,
  summarizeWireFrame,
  VOICE_DEBUG_MAX_EVENTS,
  VoiceDebugRecorder,
  type VoiceDebugSnapshot,
} from "../../apps/web/src/features/voice/voice-debug.ts";

function makeBase64(bytes: number): string {
  return Buffer.alloc(bytes, 7).toString("base64");
}

function baseSnapshot(over: Partial<VoiceDebugSnapshot> = {}): VoiceDebugSnapshot {
  return {
    time: 1_000,
    floor: { holderId: null, holderName: null, ageMs: null, leaseRemainingMs: null },
    userSpeaking: false,
    pttPressed: false,
    earId: null,
    roomMode: "round-table",
    micMode: "open",
    speakerQueue: [],
    lastSpeakerId: null,
    openQuestionOwnerId: null,
    activeUserTurn: { id: null, hasFinal: false, textLength: 0, awaitingFinalForDispatch: false },
    counters: new VoiceDebugRecorder().getCounters(),
    agents: [],
    events: [],
    ...over,
  };
}

describe("VoiceDebugRecorder ring buffer", () => {
  test("keeps only the newest 400 events and numbers them monotonically", () => {
    const rec = new VoiceDebugRecorder({ now: () => 5 });
    for (let i = 0; i < VOICE_DEBUG_MAX_EVENTS + 75; i++) {
      rec.log("engine", "tick", `n=${i}`);
    }
    const events = rec.getEvents();
    expect(VOICE_DEBUG_MAX_EVENTS).toBe(400);
    expect(events).toHaveLength(400);
    expect(events[0]!.detail).toBe("n=75");
    expect(events.at(-1)!.detail).toBe(`n=${VOICE_DEBUG_MAX_EVENTS + 74}`);
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.seq).toBe(events[i - 1]!.seq + 1);
    }
  });

  test("clear empties events and counters", () => {
    const rec = new VoiceDebugRecorder();
    rec.log("in", "x");
    rec.count("bargeIns", 3);
    rec.clear();
    expect(rec.getEvents()).toHaveLength(0);
    expect(rec.getCounters().bargeIns).toBe(0);
  });

  test("coalesces audio chunks to one byte-count summary per 500 ms window", () => {
    let now = 1_000;
    const rec = new VoiceDebugRecorder({ now: () => now });
    for (let i = 0; i < 10; i++) {
      rec.frame("in", { type: "response.output_audio.delta", delta: makeBase64(100) }, { agent: "a1", provider: "grok" });
      now += 40;
    }
    // 400 ms in: still one open aggregate and no audio events yet.
    expect(rec.getEvents().filter((e) => e.kind === "audio")).toHaveLength(1);
    now = 1_000;
    const rec2 = new VoiceDebugRecorder({ now: () => now });
    for (let i = 0; i < 30; i++) {
      rec2.audio("out", 64, { agent: "a1", provider: "grok" });
      now += 40;
    }
    const audio = rec2.getEvents().filter((e) => e.kind === "audio");
    // 1.2 s of chunks fall into three windows.
    expect(audio.length).toBeGreaterThanOrEqual(2);
    expect(audio.length).toBeLessThanOrEqual(3);
    const totalBytes = audio.reduce((sum, e) => sum + Number(/(\d+) bytes/.exec(e.detail)![1]), 0);
    expect(totalBytes).toBe(30 * 64);
    for (const e of audio) expect(e.detail).toMatch(/^\d+ chunks, \d+ bytes$/);
  });

  test("subscribe is throttled to 4 Hz and unsubscribe stops calls", async () => {
    const rec = new VoiceDebugRecorder({ notifyIntervalMs: 60 });
    let calls = 0;
    const off = rec.subscribe(() => {
      calls += 1;
    });
    for (let i = 0; i < 50; i++) rec.log("engine", "burst");
    expect(calls).toBe(1);
    await Bun.sleep(150);
    // Trailing notification for the burst, then quiet.
    expect(calls).toBe(2);
    off();
    rec.log("engine", "after");
    expect(calls).toBe(2);
    rec.dispose();
  });
});

describe("voice debug redaction", () => {
  test("never records audio payloads, SDP bodies, instructions or credentials", () => {
    const secret = "tok-SYNTHETIC_FIXTURE-0123456789";
    const longAudio = makeBase64(4_000);
    const rec = new VoiceDebugRecorder();
    rec.frame("out", { type: "input_audio_buffer.append", audio: longAudio });
    rec.frame("in", { type: "response.output_audio.delta", delta: longAudio, item_id: "item-1" });
    rec.frame("out", {
      type: "session.update",
      session: {
        instructions: "You are a private persona with confidential instructions.",
        tools: [{ name: "a" }, { name: "b" }],
        client_secret: secret,
        api_key: secret,
        headers: { Authorization: `Bearer ${secret}` },
      },
    });
    rec.frame("out", { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n" });
    rec.frame("in", {
      serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm", data: longAudio } }] } },
    });
    rec.frame("out", {
      realtimeInput: { mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: longAudio }] },
    });
    rec.log("out", "note", `Bearer ${secret}`);

    const serialised = JSON.stringify(rec.getEvents());
    expect(serialised).not.toContain(secret);
    expect(serialised).not.toContain(longAudio.slice(0, 64));
    expect(serialised).not.toContain("confidential instructions");
    expect(serialised).not.toContain("o=- 1 1");
    // Audio is kept as a byte count only.
    expect(serialised).toContain("bytes");
  });

  test("redacts an object systemInstruction instead of storing prompt parts", () => {
    const out = redactForDebug({
      setup: { systemInstruction: { parts: [{ text: "TOP SECRET PROMPT TEXT" }] }, model: "m" },
    });
    expect(out).not.toContain("TOP SECRET PROMPT TEXT");
    expect(out).toContain("omitted");
    expect(out).toContain('"model":"m"');
  });

  test("getEventsSnapshot keeps young audio buckets and flushes aged ones", () => {
    let now = 1_000;
    const rec = new VoiceDebugRecorder({ now: () => now });
    rec.audio("in", 64, { agent: "a1" });
    now += 100;
    expect(rec.getEventsSnapshot().filter((e) => e.kind === "audio")).toHaveLength(0);
    now += 450;
    expect(rec.getEventsSnapshot().filter((e) => e.kind === "audio")).toHaveLength(1);
    rec.audio("in", 64, { agent: "a1" });
    rec.flushAudioSummaries();
    expect(rec.getEventsSnapshot().filter((e) => e.kind === "audio")).toHaveLength(2);
  });

  test("redactForDebug hides secret keys, long base64 runs and nested secrets", () => {
    const text = redactForDebug({
      password: "hunter2-SYNTHETIC_FIXTURE",
      nested: { refresh_token: "r-SYNTHETIC_FIXTURE", ok: "visible" },
      blob: makeBase64(900),
    });
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("r-SYNTHETIC_FIXTURE");
    expect(text).toContain("visible");
    expect(text).toContain("[redacted]");
    expect(text.length).toBeLessThanOrEqual(260);
  });

  test("summarizeWireFrame reports audio size and flags without content", () => {
    const audio = summarizeWireFrame({ type: "response.audio.delta", delta: makeBase64(480) });
    expect(audio.kind).toBe("audio");
    expect(audio.audioBytes).toBe(480);
    expect(base64ByteLength(makeBase64(123))).toBe(123);

    const gemini = summarizeWireFrame({
      serverContent: { inputTranscription: { text: "hello there", finished: true }, turnComplete: true },
    });
    expect(gemini.kind).toBe("serverContent");
    expect(gemini.detail).toContain("finished");
    expect(gemini.detail).toContain("turnComplete");
    expect(gemini.detail).not.toContain("hello there");
  });
});

describe("floor chip and shortcut", () => {
  test("floor chip is free, held, then red after 10 s of thinking", () => {
    expect(floorChip(baseSnapshot()).tone).toBe("free");
    const held = floorChip(
      baseSnapshot({ floor: { holderId: "a", holderName: "Eve", ageMs: 3_200, leaseRemainingMs: 4_000 } }),
    );
    expect(held.tone).toBe("held");
    expect(held.label).toContain("Eve");
    const agent = {
      agentId: "a",
      name: "Eve",
      provider: "grok",
      state: "thinking",
      thinkingForMs: STUCK_THINKING_MS - 1,
      suppressed: false,
      hasActiveResponse: true,
      pendingToolCalls: 0,
      activeSources: 0,
      discardUntilBoundary: false,
      isEar: true,
    };
    expect(floorChip(baseSnapshot({ agents: [agent] })).tone).not.toBe("stuck");
    const stuck = floorChip(baseSnapshot({ agents: [{ ...agent, thinkingForMs: STUCK_THINKING_MS }] }));
    expect(stuck.tone).toBe("stuck");
    expect(stuck.label).toContain("Eve");
  });

  test("Shift+D toggles but is ignored inside inputs, textareas, selects and editable regions", () => {
    const press = (over: Record<string, unknown> = {}, target: unknown = { tagName: "DIV" }) =>
      shouldHandleDebugShortcut({
        key: "D",
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: target as EventTarget,
        ...over,
      });
    expect(press()).toBe(true);
    expect(press({ key: "d" })).toBe(true);
    expect(press({ shiftKey: false })).toBe(false);
    expect(press({ ctrlKey: true })).toBe(false);
    expect(press({ metaKey: true })).toBe(false);
    expect(press({ repeat: true })).toBe(false);
    expect(press({ key: "x" })).toBe(false);
    expect(press({}, { tagName: "INPUT" })).toBe(false);
    expect(press({}, { tagName: "TEXTAREA" })).toBe(false);
    expect(press({}, { tagName: "SELECT" })).toBe(false);
    expect(press({}, { tagName: "DIV", isContentEditable: true })).toBe(false);
    expect(press({}, { tagName: "DIV", getAttribute: (n: string) => (n === "role" ? "textbox" : null) })).toBe(false);
  });
});
