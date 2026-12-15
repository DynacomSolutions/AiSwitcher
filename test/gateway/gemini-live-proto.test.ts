import { describe, expect, test } from "bun:test";
import {
  decodeClientMessage,
  decodeFields,
  decodeGrpcStatusDetails,
  decodeServerMessage,
  decodeStreamVoiceRequest,
  decodeStreamVoiceResponse,
  encodeClientMessage,
  encodeGrpcFrame,
  encodeServerMessage,
  encodeStreamVoiceLanguageServerReply,
  encodeStreamVoiceLanguageServerResponse,
  encodeStreamVoiceMicAudio,
  encodeStreamVoiceResponse,
  encodeStreamVoiceSetup,
  encodeStreamVoiceUserTranscript,
  GrpcFrameSplitter,
  ProtoWriter,
  readVarint,
  STREAM_VOICE_BACKEND_LOCAL,
  STREAM_VOICE_BACKEND_REMOTE_AICODE,
  STREAM_VOICE_LS_METHOD,
  STREAM_VOICE_STATE,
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

  test("readVarint accepts max uint64 (10th byte 0x01) and rejects 10th-byte overflow (> 0x01)", () => {
    const maxU64 = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
    expect(readVarint(maxU64, 0)).toEqual({ value: 0xffffffffffffffffn, nextOffset: 10 });

    const overflow2 = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02]);
    expect(() => readVarint(overflow2, 0)).toThrow(/varint overflow/);

    const overflowCont = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x80, 0x01]);
    expect(() => readVarint(overflowCont, 0)).toThrow(/varint overflow/);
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
          topK: 40,
          seed: 42,
          responseMimeType: "application/json",
          presencePenalty: 0.25,
          frequencyPenalty: 0.5,
          thinkingConfig: { includeThoughts: true, thinkingBudget: 512, thinkingLevel: "HIGH" },
          maxOutputTokens: 1024,
          responseModalities: ["AUDIO", "TEXT"],
          mediaResolution: "MEDIA_RESOLUTION_MEDIUM",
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
        topK: 40,
        seed: 42,
        responseMimeType: "application/json",
        presencePenalty: 0.25,
        frequencyPenalty: 0.5,
        thinkingConfig: { includeThoughts: true, thinkingBudget: 512, thinkingLevel: "HIGH" },
        maxOutputTokens: 1024,
        responseModalities: ["AUDIO", "TEXT"],
        mediaResolution: "MEDIA_RESOLUTION_MEDIUM",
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
        asrContext: [{ text: "context", isFinal: true, languageCode: "en-US" }],
      },
    });
    expect(cu.kind).toBe("contextUpdate");
    expect(decodeClientMessage(cu.bytes)).toEqual({
      contextUpdate: {
        asrContext: [{ text: "context", isFinal: true, languageCode: "en-US" }],
      },
    });
  });

  test("exact wire tag bytes for google.gca.aicode.v1main messages", () => {
    // Part tags: text=1 (0x0a), inline_data=2 (0x12), file_data=3 (0x1a), function_call=4 (0x22),
    // function_response=5 (0x2a), executable_code=6 (0x32), code_execution_result=7 (0x3a),
    // video_metadata=8 (0x42), thought=9 (0x48), thought_signature=10 (0x52).
    const partClient = encodeClientMessage({
      clientContent: {
        turns: [
          {
            parts: [
              { text: "A" },
              { inlineData: { mimeType: "audio/pcm", data: Buffer.from([1, 2]).toString("base64") } },
              { fileData: { mimeType: "text/plain", fileUri: "gs://x" } },
              { functionCall: { name: "f" } },
              { functionResponse: { name: "f", response: { ok: true, empty: "" } } },
              { executableCode: { language: "PYTHON", code: "1+1" } },
              { codeExecutionResult: { outcome: "OUTCOME_OK", output: "2" } },
              { videoMetadata: { startOffset: "1s", endOffset: "2s", fps: 2 } },
              { thought: true },
              { thoughtSignature: Buffer.from([7, 8]).toString("base64") },
            ],
          },
        ],
      },
    });
    const ccBytes = decodeFields(partClient.bytes).find((f) => f.field === 2)!.bytes!;
    const turnBytes = decodeFields(ccBytes).find((f) => f.field === 1)!.bytes!;
    const partRawList = decodeFields(turnBytes).filter((f) => f.field === 1).map((f) => f.bytes!);
    expect(partRawList.map((b) => b[0])).toEqual([0x0a, 0x12, 0x1a, 0x22, 0x2a, 0x32, 0x3a, 0x42, 0x48, 0x52]);

    // GenerationConfig: top_k=7 as Fixed32 (0x3d), seed=8 (0x40), response_mime_type=9 (0x4a),
    // presence_penalty=12 (0x65), frequency_penalty=13 (0x6d), thinking_config=14 (0x72),
    // response_modalities=17 (0x88 0x01), media_resolution=18 (0x90 0x01). speechConfig must NOT write field 18.
    const genMsg = encodeClientMessage({
      setup: {
        model: "models/gemini-live",
        generationConfig: {
          topK: 40,
          seed: 7,
          responseMimeType: "text/plain",
          presencePenalty: 0.1,
          frequencyPenalty: 0.2,
          thinkingConfig: { includeThoughts: true },
          responseModalities: ["AUDIO"],
          mediaResolution: "MEDIA_RESOLUTION_HIGH",
          speechConfig: { languageCode: "en-US" },
        },
        realtimeInputConfig: {
          turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
          automaticActivityDetection: { disabled: true },
          activityHandling: "NO_INTERRUPTION",
        },
        contextWindowCompression: {
          triggerTokens: 32000,
          slidingWindow: { targetTokens: 16000 },
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: "t",
                parameters: { type: "OBJECT", title: "MySchema" },
              },
            ],
            googleSearch: {},
          },
        ],
      },
    });
    const setupBytes = decodeFields(genMsg.bytes).find((f) => f.field === 1)!.bytes!;
    const setupFields = decodeFields(setupBytes);

    // GenerationConfig raw bytes
    const genBytes = setupFields.find((f) => f.field === 2)!.bytes!;
    expect(genBytes[0]).toBe(0x3d); // top_k = field 7, Fixed32
    const genFields = decodeFields(genBytes);
    expect(genFields.map((f) => [f.field, f.wireType])).toEqual([
      [7, WireType.Fixed32],
      [8, WireType.Varint],
      [9, WireType.LengthDelimited],
      [12, WireType.Fixed32],
      [13, WireType.Fixed32],
      [14, WireType.LengthDelimited],
      [17, WireType.Varint],
      [18, WireType.Varint],
    ]);
    // Verify speechConfig never wrote a LengthDelimited field 18
    expect(genFields.filter((f) => f.field === 18)).toHaveLength(1);
    expect(genFields.find((f) => f.field === 18)!.wireType).toBe(WireType.Varint);

    // RealtimeInputConfig: turn_coverage=4 (0x20), automatic_activity_detection=6 (0x32), activity_handling=7 (0x38)
    const rtBytes = setupFields.find((f) => f.field === 5)!.bytes!;
    expect(rtBytes[0]).toBe(0x20);
    expect(decodeFields(rtBytes).map((f) => [f.field, f.wireType])).toEqual([
      [4, WireType.Varint],
      [6, WireType.LengthDelimited],
      [7, WireType.Varint],
    ]);

    // ContextWindowCompressionConfig: trigger_tokens=1 (0x08), sliding_window=2 (0x12)
    const cwcBytes = setupFields.find((f) => f.field === 7)!.bytes!;
    expect(cwcBytes[0]).toBe(0x08);
    expect(decodeFields(cwcBytes).map((f) => [f.field, f.wireType])).toEqual([
      [1, WireType.Varint],
      [2, WireType.LengthDelimited],
    ]);

    // Tool.google_search=7 (0x3a) and Schema.title=15 (0x7a)
    const toolBytes = setupFields.find((f) => f.field === 4)!.bytes!;
    const toolFields = decodeFields(toolBytes);
    expect(toolFields.some((f) => f.field === 7 && f.wireType === WireType.LengthDelimited)).toBe(true);
    const declBytes = toolFields.find((f) => f.field === 1)!.bytes!;
    const schemaBytes = decodeFields(declBytes).find((f) => f.field === 3)!.bytes!;
    expect(decodeFields(schemaBytes).some((f) => f.field === 15 && f.wireType === WireType.LengthDelimited)).toBe(true);

    // FunctionResponse field 4 is repeated FunctionResponsePart parts (0x22), not bool willContinue
    const frMsg = encodeClientMessage({
      toolResponse: {
        functionResponses: [
          {
            name: "f",
            parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") } }],
          },
        ],
      },
    });
    const trBytes = decodeFields(frMsg.bytes).find((f) => f.field === 4)!.bytes!;
    const frBytes = decodeFields(trBytes).find((f) => f.field === 1)!.bytes!;
    expect(decodeFields(frBytes).some((f) => f.field === 4 && f.wireType === WireType.LengthDelimited)).toBe(true);

    // BidiGenerateContentContextUpdate holds repeated AsrContext asr_context=5 (0x2a)
    const cuMsg = encodeClientMessage({
      contextUpdate: { asrContext: [{ text: "hi" }] },
    });
    const cuBytes = decodeFields(cuMsg.bytes).find((f) => f.field === 6)!.bytes!;
    expect(cuBytes[0]).toBe(0x2a);
    expect(decodeFields(cuBytes).map((f) => [f.field, f.wireType])).toEqual([[5, WireType.LengthDelimited]]);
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

  test("proactive-observer-v10 TEXT setup round-trips cleanly with transcriptions and systemInstruction", () => {
    const input = {
      setup: {
        model: "models/proactive-observer-v10",
        generationConfig: { responseModalities: ["TEXT"] },
        systemInstruction: { parts: [{ text: "Keep replies concise." }] },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    };
    const encoded = encodeClientMessage(input);
    expect(encoded.kind).toBe("setup");
    expect(encoded.model).toBe("models/proactive-observer-v10");
    expect(decodeClientMessage(encoded.bytes)).toEqual(input);
  });

  test("StreamVoice request and response frames round-trip cleanly", () => {
    expect(STREAM_VOICE_BACKEND_LOCAL).toBe(1);
    expect(STREAM_VOICE_BACKEND_REMOTE_AICODE).toBe(2);

    const setupBytes = encodeStreamVoiceSetup({
      cascadeId: "casc-SYNTHETIC_FIXTURE",
      voice: "Zephyr",
      sampleRateHertz: 16_000,
      planModel: 42,
      playbackSpeed: 1.0,
      sendsUserTranscript: false,
      runtimeEnvironment: {
        host: "antigravity_app",
        binary: "antigravity",
        os: "linux",
      },
      clientVersion: "2.39.0",
      languageServerVersion: "2.39.0",
      backend: STREAM_VOICE_BACKEND_LOCAL,
      callId: "call-SYNTHETIC_FIXTURE",
      agentName: "Gemini Live",
      personaInstructions: "Be concise.",
    });
    const decodedSetup = decodeStreamVoiceRequest(setupBytes);
    expect(decodedSetup.setup).toEqual({
      cascadeId: "casc-SYNTHETIC_FIXTURE",
      voice: "Zephyr",
      sampleRateHertz: 16_000,
      planModel: 42,
      playbackSpeed: 1.0,
      runtimeEnvironment: {
        host: "antigravity_app",
        binary: "antigravity",
        os: "linux",
      },
      clientVersion: "2.39.0",
      languageServerVersion: "2.39.0",
      backend: STREAM_VOICE_BACKEND_LOCAL,
      callId: "call-SYNTHETIC_FIXTURE",
      agentName: "Gemini Live",
      personaInstructions: "Be concise.",
    });
    expect(decodedSetup.setup?.hostedOnProxy).toBeUndefined();

    const pcm = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const micDecoded = decodeStreamVoiceRequest(encodeStreamVoiceMicAudio(pcm, 7));
    expect(micDecoded.micAudio).toEqual(pcm);
    expect(micDecoded.micSeq).toBe(7);

    const utDecoded = decodeStreamVoiceRequest(encodeStreamVoiceUserTranscript("hello there", true));
    expect(utDecoded.userTranscript).toEqual({ text: "hello there", isFinal: true });

    const utInterim = decodeStreamVoiceRequest(encodeStreamVoiceUserTranscript("partial", false));
    expect(utInterim.userTranscript).toEqual({ text: "partial" });

    const setupWithTranscript = decodeStreamVoiceRequest(
      encodeStreamVoiceSetup({
        cascadeId: "casc-SYNTHETIC_FIXTURE",
        voice: "Zephyr",
        sampleRateHertz: 16_000,
        sendsUserTranscript: true,
        callId: "call-SYNTHETIC_FIXTURE",
      }),
    );
    expect(setupWithTranscript.setup?.sendsUserTranscript).toBe(true);

    const lsRespDecoded = decodeStreamVoiceRequest(encodeStreamVoiceLanguageServerResponse(42, new Uint8Array([1, 2])));
    expect(lsRespDecoded.languageServerReply).toEqual({ callId: 42, response: new Uint8Array([1, 2]) });

    const lsDecoded = decodeStreamVoiceRequest(encodeStreamVoiceLanguageServerReply(42, 0));
    expect(lsDecoded.languageServerReply).toEqual({ callId: 42, hasEnd: true });

    const audioOut = new Uint8Array([9, 8, 7, 6]);
    const respBytes = encodeStreamVoiceResponse({
      voiceAudio: audioOut,
      status: { state: STREAM_VOICE_STATE.LISTENING, cascadeId: "casc-SYNTHETIC_FIXTURE" },
      languageServerCall: { callId: 9, method: STREAM_VOICE_LS_METHOD.GET_CASCADE_MODEL_CONFIG_DATA },
      event: { eventName: "voice_turn", attributes: { stage: "speaking" } },
      voiceTranscript: { text: "hi back", seq: 1, audioMs: 420 },
      userSpeech: { text: "hello", seq: 1, interim: false },
      clearAudio: true,
      audioTiming: { seq: 1, audioMs: 420, playbackSpeed: 1.0 },
      ackMicSeq: 7,
    });
    const decodedResp = decodeStreamVoiceResponse(respBytes);
    expect(decodedResp.voiceAudio).toEqual(audioOut);
    expect(decodedResp.status).toEqual({ state: STREAM_VOICE_STATE.LISTENING, failureReason: 0, cascadeId: "casc-SYNTHETIC_FIXTURE" });
    expect(decodedResp.event).toEqual({ eventName: "voice_turn", attributes: { stage: "speaking" } });
    expect(decodedResp.voiceTranscript).toEqual({ text: "hi back", seq: 1, audioMs: 420 });
    expect(decodedResp.userSpeech).toEqual({ text: "hello", seq: 1 });
    expect(decodedResp.clearAudio).toBe(true);
    expect(decodedResp.audioTiming).toEqual({ seq: 1, audioMs: 420, playbackSpeed: 1.0 });
    expect(decodedResp.ackMicSeq).toBe(7n);
    expect(decodedResp.frameTypes).toEqual([
      "voice_audio",
      "status:LISTENING",
      "ls_call:GET_CASCADE_MODEL_CONFIG_DATA",
      "event:voice_turn",
      "voice_transcript",
      "user_speech",
      "clear_audio",
      "audio_timing",
      "ack_mic_seq",
    ]);
  });

  test("decodeGrpcStatusDetails extracts google.rpc.ErrorInfo reasons and tolerates malformed input", () => {
    const errorInfo = new ProtoWriter();
    errorInfo.writeString(1, "LOCATION_NOT_ELIGIBLE");
    errorInfo.writeString(2, "aicode.googleapis.com");
    const anyMsg = new ProtoWriter();
    anyMsg.writeString(1, "type.googleapis.com/google.rpc.ErrorInfo");
    anyMsg.writeBytes(2, errorInfo.finish());

    const statusMsg = new ProtoWriter();
    statusMsg.writeVarint(1, 7);
    statusMsg.writeString(2, "Voice mode is not available here yet");
    statusMsg.writeMessage(3, anyMsg.finish());

    const b64 = Buffer.from(statusMsg.finish()).toString("base64").replace(/=+$/, "");
    expect(decodeGrpcStatusDetails(b64)).toEqual({
      code: 7,
      message: "Voice mode is not available here yet",
      errorReasons: ["LOCATION_NOT_ELIGIBLE"],
    });
    expect(decodeGrpcStatusDetails("")).toEqual({ errorReasons: [] });
    expect(decodeGrpcStatusDetails("%%%not-valid-proto%%%")).toEqual({ errorReasons: [] });
  });

  test("usageMetadata round-trips on field 7 and also decodes from field 10 with modality details", () => {
    const encoded = encodeServerMessage({
      serverContent: { turnComplete: true },
      usageMetadata: {
        promptTokenCount: 400,
        responseTokenCount: 120,
        totalTokenCount: 550,
        cachedContentTokenCount: 100,
        toolUsePromptTokenCount: 20,
        thoughtsTokenCount: 30,
        promptTokensDetails: [
          { modality: "AUDIO", tokenCount: 320 },
          { modality: "TEXT", tokenCount: 80 },
        ],
        responseTokensDetails: [{ modality: "AUDIO", tokenCount: 120 }],
        cacheTokensDetails: [{ modality: "TEXT", tokenCount: 100 }],
      },
    });
    const decoded = decodeServerMessage(encoded);
    expect(decoded.isTurnComplete).toBe(true);
    expect(decoded.usageMetadata).toEqual({
      promptTokenCount: 400,
      responseTokenCount: 120,
      totalTokenCount: 550,
      cachedContentTokenCount: 100,
      toolUsePromptTokenCount: 20,
      thoughtsTokenCount: 30,
      promptTokensDetails: [
        { modality: "AUDIO", tokenCount: 320 },
        { modality: "TEXT", tokenCount: 80 },
      ],
      responseTokensDetails: [{ modality: "AUDIO", tokenCount: 120 }],
      cacheTokensDetails: [{ modality: "TEXT", tokenCount: 100 }],
    });
    expect(decoded.json.usageMetadata).toEqual(decoded.usageMetadata);

    // Also verify generativelanguage field 10 wire placement with field 5 cachedContentTokenCount.
    const metaWriter = new ProtoWriter();
    metaWriter.writeVarint(1, 250);
    metaWriter.writeVarint(2, 60);
    metaWriter.writeVarint(5, 50);
    metaWriter.writeVarint(10, 15);
    const outer = new ProtoWriter();
    outer.writeMessage(10, metaWriter.finish());
    const fromField10 = decodeServerMessage(outer.finish());
    expect(fromField10.usageMetadata).toEqual({
      promptTokenCount: 250,
      responseTokenCount: 60,
      cachedContentTokenCount: 50,
      thoughtsTokenCount: 15,
    });
  });
});
