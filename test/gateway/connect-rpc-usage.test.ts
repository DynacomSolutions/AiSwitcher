import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  encodeConnectFrame,
  extractGrokbuildRequestModel,
} from "../../src/gateway/connect-rpc.ts";
import { ProtoWriter } from "../../src/gateway/gemini-live-proto.ts";
import { estimateCost, UsageTap } from "../../src/gateway/usage.ts";

const enc = new TextEncoder();

function buildTokenUsageProto(counts: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): Uint8Array {
  const w = new ProtoWriter();
  w.writeVarint(1, counts.input);
  w.writeVarint(2, counts.output);
  if (counts.cacheRead !== undefined) w.writeVarint(3, counts.cacheRead);
  if (counts.cacheWrite !== undefined) w.writeVarint(4, counts.cacheWrite);
  return w.finish();
}

function buildModelDetailsProto(modelId: string, displayModelId?: string): Uint8Array {
  const w = new ProtoWriter();
  w.writeString(1, modelId);
  if (displayModelId) w.writeString(2, displayModelId);
  return w.finish();
}

describe("ConnectRPC UsageTap for grokbuild (cursor style)", () => {
  test("extracts tokens and cost from enveloped application/connect+json stream split across chunks", () => {
    const tap = new UsageTap("cursor", "application/connect+json");
    const frame1 = encodeConnectFrame(
      enc.encode(JSON.stringify({ interactionUpdate: { textDelta: { text: "hello" } }, modelDetails: { modelId: "grok-build-latest" } })),
    );
    const frame2 = encodeConnectFrame(
      enc.encode(
        JSON.stringify({
          interactionUpdate: {
            stepCompleted: {
              tokenUsage: {
                inputTokens: "1200",
                outputTokens: "400",
                cacheReadTokens: "300",
                cacheWriteTokens: "50",
              },
            },
          },
        }),
      ),
    );
    const endFrame = encodeConnectFrame(enc.encode("{}"), CONNECT_FLAG_END_STREAM);

    const combined = new Uint8Array(frame1.byteLength + frame2.byteLength + endFrame.byteLength);
    combined.set(frame1, 0);
    combined.set(frame2, frame1.byteLength);
    combined.set(endFrame, frame1.byteLength + frame2.byteLength);

    // Feed 7 bytes at a time to exercise cross-chunk envelope reassembly.
    for (let i = 0; i < combined.byteLength; i += 7) {
      tap.write(combined.subarray(i, Math.min(i + 7, combined.byteLength)));
    }

    const counts = tap.result();
    expect(tap.status()).toBe("ok");
    expect(counts).toEqual({
      model: "grok-build-latest",
      inputTokens: 1200,
      outputTokens: 400,
      cacheReadTokens: 300,
      cacheWriteTokens: 50,
    });
    // grok-build-latest rates: in 2, out 6, cacheRead 0.3, cacheWrite 2 per 1M.
    const expectedCost = (1200 * 2 + 400 * 6 + 300 * 0.3 + 50 * 2) / 1_000_000;
    expect(estimateCost("grokbuild", counts)).toBeCloseTo(expectedCost, 10);
  });

  test("decompresses gzipped ConnectRPC JSON frames and captures EndStream errors", () => {
    const tap = new UsageTap("cursor", "application/connect+json");
    const gzPayload = new Uint8Array(
      gzipSync(
        enc.encode(
          JSON.stringify({
            model: "grok-4.7-build",
            token_usage: { input_tokens: 500, output_tokens: 150, cache_read_tokens: 100 },
          }),
        ),
      ),
    );
    const dataFrame = encodeConnectFrame(gzPayload, CONNECT_FLAG_COMPRESSED);
    const errFrame = encodeConnectFrame(
      enc.encode(JSON.stringify({ error: { code: "resource_exhausted", message: "quota reached" } })),
      CONNECT_FLAG_END_STREAM,
    );

    tap.write(dataFrame);
    tap.write(errFrame);

    const counts = tap.result();
    expect(tap.status()).toBe("ok");
    expect(counts).toEqual({
      model: "grok-4.7-build",
      inputTokens: 500,
      outputTokens: 150,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
    });
    expect(tap.streamError()).toMatchObject({ code: "resource_exhausted", message: "quota reached" });
  });

  test("extracts TokenUsage and ModelDetails from binary application/connect+proto frames (including gzip)", () => {
    const tap = new UsageTap("cursor", "application/connect+proto");

    // Frame 1: AgentServerMessage -> interaction_update (1) -> token_delta (8) -> tokens (1) = 40
    const delta1 = new ProtoWriter();
    delta1.writeVarint(1, 40);
    const iu1 = new ProtoWriter();
    iu1.writeMessage(8, delta1.finish());
    const msg1 = new ProtoWriter();
    msg1.writeMessage(1, iu1.finish());

    // Frame 2: second token_delta = 35 (total delta = 75)
    const delta2 = new ProtoWriter();
    delta2.writeVarint(1, 35);
    const iu2 = new ProtoWriter();
    iu2.writeMessage(8, delta2.finish());
    const msg2 = new ProtoWriter();
    msg2.writeMessage(1, iu2.finish());

    // Frame 3 (gzipped): final AgentServerMessage with TokenUsage + ModelDetails
    const msg3 = new ProtoWriter();
    msg3.writeMessage(4, buildModelDetailsProto("grok-build-latest"));
    msg3.writeMessage(12, buildTokenUsageProto({ input: 2_000, output: 250, cacheRead: 500, cacheWrite: 100 }));
    const gzMsg3 = new Uint8Array(gzipSync(msg3.finish()));

    const f1 = encodeConnectFrame(msg1.finish());
    const f2 = encodeConnectFrame(msg2.finish());
    const f3 = encodeConnectFrame(gzMsg3, CONNECT_FLAG_COMPRESSED);
    const end = encodeConnectFrame(enc.encode("{}"), CONNECT_FLAG_END_STREAM);

    const streamBytes = new Uint8Array(f1.byteLength + f2.byteLength + f3.byteLength + end.byteLength);
    let at = 0;
    for (const part of [f1, f2, f3, end]) {
      streamBytes.set(part, at);
      at += part.byteLength;
    }

    // Feed 5 bytes at a time across frame boundaries.
    for (let i = 0; i < streamBytes.byteLength; i += 5) {
      tap.write(streamBytes.subarray(i, Math.min(i + 5, streamBytes.byteLength)));
    }

    const counts = tap.result();
    expect(tap.status()).toBe("ok");
    expect(counts).toEqual({
      model: "grok-build-latest",
      inputTokens: 2000,
      outputTokens: 250,
      cacheReadTokens: 500,
      cacheWriteTokens: 100,
    });
    const expectedCost = (2000 * 2 + 250 * 6 + 500 * 0.3 + 100 * 2) / 1_000_000;
    expect(estimateCost("grokbuild", counts)).toBeCloseTo(expectedCost, 10);
  });

  test("accumulates additive InteractionUpdate.token_delta frames when no final TokenUsage frame arrives", () => {
    const tap = new UsageTap("cursor", "application/connect+proto");
    for (const n of [12, 18, 25]) {
      const td = new ProtoWriter();
      td.writeVarint(1, n);
      const iu = new ProtoWriter();
      iu.writeMessage(8, td.finish());
      const msg = new ProtoWriter();
      msg.writeMessage(1, iu.finish());
      tap.write(encodeConnectFrame(msg.finish()));
    }
    expect(tap.status()).toBe("ok");
    expect(tap.result()).toEqual({
      inputTokens: 0,
      outputTokens: 55,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  test("extracts TokenUsage from unary application/proto response", () => {
    const tap = new UsageTap("cursor", "application/proto");
    const msg = new ProtoWriter();
    msg.writeMessage(4, buildModelDetailsProto("grok-build-0.1"));
    msg.writeMessage(9, buildTokenUsageProto({ input: 600, output: 120, cacheRead: 200 }));
    tap.write(msg.finish());

    const counts = tap.result();
    expect(tap.status()).toBe("ok");
    expect(counts).toEqual({
      model: "grok-build-0.1",
      inputTokens: 600,
      outputTokens: 120,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });
    const expectedCost = (600 * 1 + 120 * 2 + 200 * 0.2) / 1_000_000;
    expect(estimateCost("grokbuild", counts)).toBeCloseTo(expectedCost, 10);
  });

  test("extractGrokbuildRequestModel extracts model from ConnectRPC JSON and protobuf requests", () => {
    // Enveloped ConnectRPC JSON request
    const jsonReq = encodeConnectFrame(enc.encode(JSON.stringify({ runRequest: { modelDetails: { modelId: "grok-build-latest" } } })));
    expect(extractGrokbuildRequestModel(jsonReq)).toBe("grok-build-latest");

    // Enveloped gzipped ConnectRPC protobuf AgentClientMessage -> run_request(1) -> model_details(4) -> model_id(1)
    const runReq = new ProtoWriter();
    runReq.writeMessage(4, buildModelDetailsProto("grok-4.7-build"));
    const clientMsg = new ProtoWriter();
    clientMsg.writeMessage(1, runReq.finish());
    const protoReq = encodeConnectFrame(new Uint8Array(gzipSync(clientMsg.finish())), CONNECT_FLAG_COMPRESSED);
    expect(extractGrokbuildRequestModel(protoReq)).toBe("grok-4.7-build");
  });
});
