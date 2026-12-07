import { describe, expect, test } from "bun:test";
import {
  decodeClientMessage,
  decodeFields,
  decodeServerMessage,
  encodeClientMessage,
  encodeGrpcFrame,
  encodeServerMessage,
  GrpcFrameSplitter,
  ProtoWriter,
  WireType,
} from "../../src/gateway/gemini-live-proto.ts";

describe("gemini-live-proto: wire primitives and gRPC framing", () => {
  test("varint, float32, float64, bytes, and empty message encode/decode", () => {
    const w = new ProtoWriter();
    w.writeVarint(1, 0);
    w.writeVarint(2, 150);
    w.writeVarint(3, -1);
    w.writeFloat(4, 0.5);
    w.writeDouble(5, 3.141592653589793);
    w.writeString(6, "hello");
    w.writeMessage(7, new Uint8Array(0));
    const bytes = w.finish();

    const fields = decodeFields(bytes);
    expect(fields.map((f) => [f.field, f.wireType])).toEqual([
      [1, WireType.Varint],
      [2, WireType.Varint],
      [3, WireType.Varint],
      [4, WireType.Fixed32],
      [5, WireType.Fixed64],
      [6, WireType.LengthDelimited],
      [7, WireType.LengthDelimited],
    ]);
    expect(fields[1]!.varint).toBe(150n);
    expect(fields[5]!.bytes).toEqual(new TextEncoder().encode("hello"));
    expect(fields[6]!.bytes).toEqual(new Uint8Array(0));
  });

  test("gRPC 5-byte frame encoder and splitter across arbitrary chunk boundaries", () => {
    const p1 = new Uint8Array([1, 2, 3]);
    const p2 = new Uint8Array(0);
    const p3 = new Uint8Array([10, 20, 30, 40, 50]);
    const combined = Buffer.concat([
      encodeGrpcFrame(p1),
      encodeGrpcFrame(p2),
      encodeGrpcFrame(p3, true),
    ]);

    const splitter = new GrpcFrameSplitter();
    const out: Array<{ compressed: boolean; payload: Uint8Array }> = [];
    // Feed 1 byte at a time to exercise header and payload split boundaries.
    for (let i = 0; i < combined.length; i++) {
      out.push(...splitter.push(combined.subarray(i, i + 1)));
    }
    expect(splitter.bufferedBytes).toBe(0);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({ compressed: false, payload: p1 });
    expect(out[1]).toEqual({ compressed: false, payload: p2 });
    expect(out[2]).toEqual({ compressed: true, payload: p3 });
  });

  test("gRPC splitter rejects oversized frames and invalid compression flags", () => {
    const splitter = new GrpcFrameSplitter(16);
    const big = encodeGrpcFrame(new Uint8Array(32));
    expect(() => splitter.push(big)).toThrow(/exceeds limit/);

    const badFlag = new Uint8Array([2, 0, 0, 0, 0]);
    expect(() => new GrpcFrameSplitter().push(badFlag)).toThrow(/invalid gRPC compression flag/);
  });
});

describe("gemini-live-proto: BidiGenerateContentClientMessage round-trip", () => {
  test("setup message with generationConfig, modalities, systemInstruction, transcriptions, resumption, compression, and proactivity", () => {
    const input = {
      setup: {
        model: "models/gemini-2.5-flash-native-audio-preview-12-2025",
        generationConfig: {
          temperature: 0.75,
          maxOutputTokens: 1024,
          responseModalities: ["AUDIO", "TEXT"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: {
                voiceName: "Aoede",
              },
            },
            languageCode: "en-US",
          },
          enableAffectiveDialog: true,
        },
        systemInstruction: {
          role: "user",
          parts: [{ text: "Be concise." }],
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: "get_weather",
                description: "Get current weather",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    city: { type: "STRING", description: "City name" },
                  },
                  required: ["city"],
                },
              },
            ],
          },
        ],
        realtimeInputConfig: {
          automaticActivityDetection: {
            disabled: false,
            prefixPaddingMs: 20,
            silenceDurationMs: 500,
          },
          activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
          turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
        },
        sessionResumption: {
          handle: "resume-handle-SYNTHETIC_FIXTURE",
          transparent: true,
        },
        contextWindowCompression: {
          slidingWindow: { targetTokens: 16000 },
          triggerTokens: 32000,
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        proactivity: { proactiveAudio: true },
      },
      messageId: "msg-1",
    };

    const encoded = encodeClientMessage(input);
    expect(encoded.kind).toBe("setup");
    expect(encoded.model).toBe("models/gemini-2.5-flash-native-audio-preview-12-2025");
    expect(encoded.audioBytesIn).toBe(0);

    const decoded = decodeClientMessage(encoded.bytes);
    expect(decoded.messageId).toBe("msg-1");
    expect(decoded.setup).toMatchObject({
      model: input.setup.model,
      generationConfig: {
        temperature: 0.75,
        maxOutputTokens: 1024,
        responseModalities: ["AUDIO", "TEXT"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } },
          languageCode: "en-US",
        },
        enableAffectiveDialog: true,
      },
      systemInstruction: { role: "user", parts: [{ text: "Be concise." }] },
      sessionResumption: { handle: "resume-handle-SYNTHETIC_FIXTURE", transparent: true },
      contextWindowCompression: { slidingWindow: { targetTokens: 16000 }, triggerTokens: 32000 },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      proactivity: { proactiveAudio: true },
    });
  });

  test("realtimeInput audio, audioStreamEnd, video, text, activityStart, activityEnd", () => {
    const pcm = new Uint8Array([0, 1, 2, 3, 254, 255]);
    const b64 = Buffer.from(pcm).toString("base64");

    const encoded = encodeClientMessage({
      realtimeInput: {
        audio: { mimeType: "audio/pcm;rate=16000", data: b64 },
        audioStreamEnd: true,
        text: "hello live",
        activityStart: {},
        activityEnd: {},
      },
    });
    expect(encoded.kind).toBe("realtimeInput");
    expect(encoded.audioBytesIn).toBe(pcm.byteLength);

    const decoded = decodeClientMessage(encoded.bytes);
    expect(decoded).toEqual({
      realtimeInput: {
        audio: { mimeType: "audio/pcm;rate=16000", data: b64 },
        audioStreamEnd: true,
        text: "hello live",
        activityStart: {},
        activityEnd: {},
      },
    });
  });

  test("clientContent, toolResponse, and contextUpdate round-trip", () => {
    const cc = encodeClientMessage({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "ping" }] }],
        turnComplete: true,
      },
    });
    expect(cc.kind).toBe("clientContent");
    expect(decodeClientMessage(cc.bytes)).toEqual({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "ping" }] }],
        turnComplete: true,
      },
    });

    const tr = encodeClientMessage({
      toolResponse: {
        functionResponses: [
          {
            id: "call-1",
            name: "get_weather",
            response: { tempC: 22, sunny: true, tags: ["clear", null] },
          },
        ],
      },
    });
    expect(tr.kind).toBe("toolResponse");
    expect(decodeClientMessage(tr.bytes)).toEqual({
      toolResponse: {
        functionResponses: [
          {
            id: "call-1",
            name: "get_weather",
            response: { tempC: 22, sunny: true, tags: ["clear", null] },
          },
        ],
      },
    });

    const cu = encodeClientMessage({
      contextUpdate: {
        turns: [{ role: "user", parts: [{ text: "context" }] }],
      },
    });
    expect(cu.kind).toBe("contextUpdate");
    expect(decodeClientMessage(cu.bytes)).toEqual({
      contextUpdate: {
        turns: [{ role: "user", parts: [{ text: "context" }] }],
      },
    });
  });
});

describe("gemini-live-proto: BidiGenerateContentServerMessage round-trip", () => {
  test("setupComplete", () => {
    const raw = encodeServerMessage({ setupComplete: {} });
    const decoded = decodeServerMessage(raw);
    expect(decoded.isSetupComplete).toBe(true);
    expect(decoded.isTurnComplete).toBe(false);
    expect(decoded.audioBytesOut).toBe(0);
    expect(decoded.json).toEqual({ setupComplete: {} });
  });

  test("serverContent with modelTurn audio, transcriptions, generationComplete, turnComplete, interrupted, waitingForInput", () => {
    const pcmOut = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
    const b64 = Buffer.from(pcmOut).toString("base64");
    const msg = {
      serverContent: {
        modelTurn: {
          role: "model",
          parts: [
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: b64 } },
            { text: "Hello there" },
          ],
        },
        generationComplete: true,
        turnComplete: true,
        interrupted: true,
        inputTranscription: { text: "hi", finished: true },
        outputTranscription: { text: "Hello there", finished: true },
        waitingForInput: true,
      },
    };
    const raw = encodeServerMessage(msg);
    const decoded = decodeServerMessage(raw);
    expect(decoded.isSetupComplete).toBe(false);
    expect(decoded.isTurnComplete).toBe(true);
    expect(decoded.audioBytesOut).toBe(pcmOut.byteLength);
    expect(decoded.json).toEqual(msg);
  });

  test("toolCall, toolCallCancellation, goAway, and sessionResumptionUpdate", () => {
    const toolCall = {
      toolCall: {
        functionCalls: [{ id: "fc-1", name: "lookup", args: { query: "test", count: 3 } }],
      },
    };
    expect(decodeServerMessage(encodeServerMessage(toolCall)).json).toEqual(toolCall);

    const cancel = { toolCallCancellation: { ids: ["fc-1", "fc-2"] } };
    expect(decodeServerMessage(encodeServerMessage(cancel)).json).toEqual(cancel);

    const goAway = { goAway: { timeLeft: "30.5s" } };
    expect(decodeServerMessage(encodeServerMessage(goAway)).json).toEqual(goAway);

    const sru = { sessionResumptionUpdate: { newHandle: "h-2-SYNTHETIC_FIXTURE", resumable: true } };
    expect(decodeServerMessage(encodeServerMessage(sru)).json).toEqual(sru);
  });
});
