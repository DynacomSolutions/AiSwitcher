/**
 * ConnectRPC envelope framing and Cursor / Grok Build wire-format usage extraction.
 *
 * ConnectRPC streaming responses (`application/connect+json`, `application/connect+proto`,
 * `application/grpc*`) wrap each message in a 5-byte prefix:
 *   byte 0: flags bitmask (0x01 = compressed, 0x02 = Connect end-of-stream JSON)
 *   bytes 1..4: big-endian uint32 payload byte length
 *
 * Unary responses (`application/proto`, `application/json`) carry a raw message payload.
 * Extraction is strictly passive: it never alters relayed bytes and never throws.
 */
import { gunzipSync } from "node:zlib";
import { decodeFields, WireType, type ProtoField } from "./gemini-live-proto.ts";

export const CONNECT_FLAG_COMPRESSED = 0x01;
export const CONNECT_FLAG_END_STREAM = 0x02;

export interface ConnectFrame {
  flags: number;
  compressed: boolean;
  endStream: boolean;
  payload: Uint8Array;
}

export interface CursorExtractedUsage {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Additive output token delta from streamed `InteractionUpdate.tokenDelta` frames. */
  outputTokensDelta?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

type Obj = Record<string, unknown>;
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Parses a non-negative integer from either a JSON number or a proto3 int64 decimal string. */
function nonNegInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return Math.floor(v);
  if (typeof v === "string" && /^\d{1,15}$/.test(v)) {
    const n = Number(v);
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  return undefined;
}

/** True for ConnectRPC / gRPC 5-byte enveloped streaming content types. */
export function isConnectEnvelopedContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return ct.includes("application/connect+") || ct.includes("application/grpc");
}

/** True for unary protobuf content types (raw message bytes without a 5-byte envelope). */
export function isConnectProtoUnaryContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  return ct.includes("application/proto") || ct.includes("application/x-protobuf");
}

/** Encodes a single ConnectRPC 5-byte enveloped frame (used by tests and fixtures). */
export function encodeConnectFrame(payload: Uint8Array, flags = 0): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = flags & 0xff;
  const view = new DataView(out.buffer, out.byteOffset, 5);
  view.setUint32(1, payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

function isGzipBytes(buf: Uint8Array): boolean {
  return buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

/** Decompresses a gzip-encoded ConnectRPC payload; returns undefined on corrupt or unsupported data. */
export function decompressConnectPayload(payload: Uint8Array, compressed: boolean): Uint8Array | undefined {
  if (!compressed && !isGzipBytes(payload)) return payload;
  if (payload.byteLength === 0) return payload;
  try {
    return new Uint8Array(gunzipSync(payload));
  } catch {
    return undefined;
  }
}

const MODEL_ID_RE = /^(?=[a-z0-9._:/-]*[a-z])(?=[a-z0-9._:/-]*[-._/0-9])[a-z0-9][a-z0-9._:/-]{1,127}$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validModelId(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (!trimmed || UUID_RE.test(trimmed)) return undefined;
  if (!MODEL_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

function extractModelFromJsonObj(obj: Obj): string | undefined {
  for (const key of ["model", "modelId", "model_id", "modelName", "model_name", "displayModelId", "display_model_id"]) {
    const m = validModelId(obj[key]);
    if (m) return m;
  }
  const details = isObj(obj.modelDetails) ? obj.modelDetails : isObj(obj.model_details) ? obj.model_details : undefined;
  if (details) {
    for (const key of ["modelId", "model_id", "displayModelId", "display_model_id", "modelName", "model_name"]) {
      const m = validModelId(details[key]);
      if (m) return m;
    }
  }
  return undefined;
}

function extractCountsFromUsageObj(u: Obj): Omit<CursorExtractedUsage, "model"> | undefined {
  const directIn = nonNegInt(u.inputTokens) ?? nonNegInt(u.input_tokens);
  const promptIn = nonNegInt(u.promptTokens) ?? nonNegInt(u.prompt_tokens) ?? nonNegInt(u.promptTokenCount) ?? nonNegInt(u.prompt_token_count);
  const out =
    nonNegInt(u.outputTokens) ??
    nonNegInt(u.output_tokens) ??
    nonNegInt(u.completionTokens) ??
    nonNegInt(u.completion_tokens) ??
    nonNegInt(u.candidatesTokenCount) ??
    nonNegInt(u.candidates_token_count) ??
    nonNegInt(u.responseTokenCount) ??
    nonNegInt(u.response_token_count);
  const promptDetails = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : isObj(u.input_tokens_details) ? u.input_tokens_details : undefined;
  const cacheRead =
    nonNegInt(u.cacheReadTokens) ??
    nonNegInt(u.cache_read_tokens) ??
    nonNegInt(u.cacheReadInputTokens) ??
    nonNegInt(u.cache_read_input_tokens) ??
    nonNegInt(u.cachedTokens) ??
    nonNegInt(u.cached_tokens) ??
    nonNegInt(u.cachedContentTokenCount) ??
    nonNegInt(u.cached_content_token_count) ??
    (promptDetails ? nonNegInt(promptDetails.cached_tokens) ?? nonNegInt(promptDetails.cachedTokens) : undefined);
  const cacheWrite =
    nonNegInt(u.cacheWriteTokens) ??
    nonNegInt(u.cache_write_tokens) ??
    nonNegInt(u.cacheCreationInputTokens) ??
    nonNegInt(u.cache_creation_input_tokens);

  let inputTokens = directIn;
  let cacheReadTokens = cacheRead;
  if (inputTokens === undefined && promptIn !== undefined) {
    const read = Math.min(cacheRead ?? 0, promptIn);
    inputTokens = promptIn - read;
    if (cacheRead !== undefined) cacheReadTokens = read;
  }

  if (inputTokens === undefined && out === undefined && cacheReadTokens === undefined && cacheWrite === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(out !== undefined ? { outputTokens: out } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

/**
 * Extracts token usage and model metadata from a Cursor / Grok Build ConnectRPC JSON object.
 * Inspects both top-level fields and nested message wrappers (`interactionUpdate`, `stepCompleted`,
 * `turnEnded`, `usageUpdate`, `result`, `response`, `metadata`, `metrics`).
 */
export function extractCursorJsonUsage(root: Obj): CursorExtractedUsage | undefined {
  let model: string | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let outputTokensDelta: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;

  const mergeCounts = (c: Omit<CursorExtractedUsage, "model"> | undefined): void => {
    if (!c) return;
    if (c.inputTokens !== undefined) inputTokens = inputTokens === undefined ? c.inputTokens : Math.max(inputTokens, c.inputTokens);
    if (c.outputTokens !== undefined) outputTokens = outputTokens === undefined ? c.outputTokens : Math.max(outputTokens, c.outputTokens);
    if (c.cacheReadTokens !== undefined) cacheReadTokens = cacheReadTokens === undefined ? c.cacheReadTokens : Math.max(cacheReadTokens, c.cacheReadTokens);
    if (c.cacheWriteTokens !== undefined) cacheWriteTokens = cacheWriteTokens === undefined ? c.cacheWriteTokens : Math.max(cacheWriteTokens, c.cacheWriteTokens);
  };

  const visited = new Set<Obj>();
  const walk = (node: Obj, depth: number): void => {
    if (depth > 6 || visited.has(node)) return;
    visited.add(node);

    const foundModel = extractModelFromJsonObj(node);
    if (foundModel) model = foundModel;

    for (const usageKey of ["tokenUsage", "token_usage", "usage", "usageMetadata", "usage_metadata"]) {
      const candidate = node[usageKey];
      if (isObj(candidate)) mergeCounts(extractCountsFromUsageObj(candidate));
    }

    const tokenDelta = isObj(node.tokenDelta) ? node.tokenDelta : isObj(node.token_delta) ? node.token_delta : undefined;
    if (tokenDelta) {
      const delta = nonNegInt(tokenDelta.tokens);
      if (delta !== undefined && delta > 0) {
        outputTokensDelta = (outputTokensDelta ?? 0) + delta;
      }
    }

    for (const key of [
      "interactionUpdate",
      "interaction_update",
      "stepCompleted",
      "step_completed",
      "turnEnded",
      "turn_ended",
      "usageUpdate",
      "usage_update",
      "result",
      "response",
      "message",
      "metadata",
      "metrics",
    ]) {
      const child = node[key];
      if (isObj(child)) walk(child, depth + 1);
    }
  };

  walk(root, 0);

  if (
    model === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    outputTokensDelta === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(outputTokensDelta !== undefined ? { outputTokensDelta } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

// --- Protobuf wire-format extraction -----------------------------------------

function safeDecodeFields(buf: Uint8Array): ProtoField[] | undefined {
  if (buf.byteLength === 0) return undefined;
  try {
    return decodeFields(buf);
  } catch {
    return undefined;
  }
}

function safeUtf8(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > 256) return undefined;
  try {
    return textDecoder.decode(bytes);
  } catch {
    return undefined;
  }
}

function varintToNonNegSafeInt(v: bigint | undefined): number | undefined {
  if (v === undefined || v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(v);
}

/**
 * Decodes a strict `TokenUsage` protobuf message:
 *   field 1 (varint): input_tokens
 *   field 2 (varint): output_tokens
 *   field 3 (varint): cache_read_tokens
 *   field 4 (varint): cache_write_tokens
 *
 * Requires every field to be a varint in `{1, 2, 3, 4}` and both field 1 and field 2
 * to be present so unrelated messages cannot produce false token counts.
 */
function decodeStrictTokenUsage(buf: Uint8Array): Omit<CursorExtractedUsage, "model"> | undefined {
  const fields = safeDecodeFields(buf);
  if (!fields || fields.length < 2) return undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  for (const f of fields) {
    if (f.wireType !== WireType.Varint) return undefined;
    const val = varintToNonNegSafeInt(f.varint);
    if (val === undefined) return undefined;
    switch (f.field) {
      case 1:
        inputTokens = val;
        break;
      case 2:
        outputTokens = val;
        break;
      case 3:
        cacheReadTokens = val;
        break;
      case 4:
        cacheWriteTokens = val;
        break;
      default:
        return undefined;
    }
  }
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

/** Decodes `InteractionUpdate.token_delta` (`TokenDeltaUpdate { int32 tokens = 1; }`). */
function decodeTokenDeltaUpdate(buf: Uint8Array): number | undefined {
  const fields = safeDecodeFields(buf);
  if (!fields || fields.length === 0) return undefined;
  let tokens: number | undefined;
  for (const f of fields) {
    if (f.field === 1 && f.wireType === WireType.Varint) {
      tokens = varintToNonNegSafeInt(f.varint);
    } else {
      return undefined;
    }
  }
  return tokens !== undefined && tokens > 0 ? tokens : undefined;
}

/** Decodes `ModelDetails` (`model_id = 1`, `display_model_id = 2`, `display_name = 3`). */
function decodeModelDetails(buf: Uint8Array): string | undefined {
  const fields = safeDecodeFields(buf);
  if (!fields || fields.length === 0) return undefined;
  let modelId: string | undefined;
  let displayModelId: string | undefined;
  for (const f of fields) {
    if (f.wireType !== WireType.LengthDelimited || !f.bytes) continue;
    if (f.field === 1) modelId = validModelId(safeUtf8(f.bytes));
    else if (f.field === 2) displayModelId = validModelId(safeUtf8(f.bytes));
  }
  return modelId ?? displayModelId;
}

/**
 * Extracts token usage and model metadata from a Cursor / Grok Build ConnectRPC protobuf payload.
 * Recognises:
 * - `AgentServerMessage.interaction_update` (field 1) -> `token_delta` (field 8) and nested `TokenUsage`
 * - Top-level or nested `TokenUsage` messages (`input_tokens=1, output_tokens=2, cache_read_tokens=3, cache_write_tokens=4`)
 * - `ModelDetails` submessages (`model_id=1, display_model_id=2`)
 */
export function extractCursorProtoUsage(payload: Uint8Array): CursorExtractedUsage | undefined {
  const topFields = safeDecodeFields(payload);
  if (!topFields) return undefined;

  let model: string | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let outputTokensDelta: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;

  const mergeCounts = (c: Omit<CursorExtractedUsage, "model"> | undefined): void => {
    if (!c) return;
    if (c.inputTokens !== undefined) inputTokens = inputTokens === undefined ? c.inputTokens : Math.max(inputTokens, c.inputTokens);
    if (c.outputTokens !== undefined) outputTokens = outputTokens === undefined ? c.outputTokens : Math.max(outputTokens, c.outputTokens);
    if (c.cacheReadTokens !== undefined) cacheReadTokens = cacheReadTokens === undefined ? c.cacheReadTokens : Math.max(cacheReadTokens, c.cacheReadTokens);
    if (c.cacheWriteTokens !== undefined) cacheWriteTokens = cacheWriteTokens === undefined ? c.cacheWriteTokens : Math.max(cacheWriteTokens, c.cacheWriteTokens);
  };

  // Direct TokenUsage message.
  const directUsage = decodeStrictTokenUsage(payload);
  if (directUsage) mergeCounts(directUsage);

  const inspectSubmessage = (bytes: Uint8Array, depth: number): void => {
    if (depth > 4) return;
    const usage = decodeStrictTokenUsage(bytes);
    if (usage) {
      mergeCounts(usage);
      return;
    }
    const fields = safeDecodeFields(bytes);
    if (!fields) return;
    for (const f of fields) {
      if (f.wireType !== WireType.LengthDelimited || !f.bytes) continue;
      if (f.field === 4 && model === undefined) {
        const m = decodeModelDetails(f.bytes);
        if (m) model = m;
      }
      inspectSubmessage(f.bytes, depth + 1);
    }
  };

  for (const f of topFields) {
    if (f.wireType !== WireType.LengthDelimited || !f.bytes) continue;
    if (f.field === 1) {
      // AgentServerMessage.interaction_update
      const iuFields = safeDecodeFields(f.bytes);
      if (iuFields) {
        for (const iuf of iuFields) {
          if (iuf.wireType !== WireType.LengthDelimited || !iuf.bytes) continue;
          if (iuf.field === 8) {
            // InteractionUpdate.token_delta
            const delta = decodeTokenDeltaUpdate(iuf.bytes);
            if (delta !== undefined) outputTokensDelta = (outputTokensDelta ?? 0) + delta;
          } else {
            inspectSubmessage(iuf.bytes, 1);
          }
        }
        continue;
      }
    }
    // Check for top-level TokenUsage or ModelDetails or nested wrapper containing them.
    const nestedUsage = decodeStrictTokenUsage(f.bytes);
    if (nestedUsage) {
      mergeCounts(nestedUsage);
      continue;
    }
    if (f.field === 4 && model === undefined) {
      const m = decodeModelDetails(f.bytes);
      if (m) {
        model = m;
        continue;
      }
    }
    inspectSubmessage(f.bytes, 1);
  }

  if (
    model === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    outputTokensDelta === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(outputTokensDelta !== undefined ? { outputTokensDelta } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

/**
 * Extracts the requested model ID from a Grok Build / Cursor ConnectRPC request body
 * (enveloped or unary, JSON or protobuf `AgentClientMessage.run_request.model_details.model_id`).
 */
export function extractGrokbuildRequestModel(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes || bytes.byteLength === 0) return undefined;
  let payload = bytes;
  // Unwrap leading 5-byte ConnectRPC envelope when present.
  if (bytes.byteLength >= 5 && (bytes[0]! & ~0x03) === 0) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, 5);
    const len = view.getUint32(1, false);
    if (len > 0 && 5 + len <= bytes.byteLength) {
      const raw = bytes.subarray(5, 5 + len);
      const decompressed = decompressConnectPayload(raw, (bytes[0]! & CONNECT_FLAG_COMPRESSED) !== 0);
      if (decompressed) payload = decompressed;
    }
  } else if (isGzipBytes(bytes)) {
    const decompressed = decompressConnectPayload(bytes, true);
    if (decompressed) payload = decompressed;
  }

  // JSON payload (unary application/json or enveloped application/connect+json).
  let firstNonWs = 0;
  while (firstNonWs < payload.byteLength && (payload[firstNonWs] === 0x20 || payload[firstNonWs] === 0x09 || payload[firstNonWs] === 0x0a || payload[firstNonWs] === 0x0d)) {
    firstNonWs += 1;
  }
  if (firstNonWs < payload.byteLength && payload[firstNonWs] === 0x7b) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(payload.subarray(firstNonWs)));
      if (isObj(parsed)) {
        const direct = extractModelFromJsonObj(parsed);
        if (direct) return direct;
        for (const k of ["runRequest", "run_request", "request"]) {
          if (isObj(parsed[k])) {
            const nested = extractModelFromJsonObj(parsed[k] as Obj);
            if (nested) return nested;
          }
        }
      }
    } catch {
      // Not valid JSON; fall through to protobuf inspection.
    }
  }

  // Protobuf payload: AgentClientMessage -> run_request (field 1) -> model_details (field 4) -> model_id (field 1).
  const topFields = safeDecodeFields(payload);
  if (!topFields) return undefined;
  for (const f of topFields) {
    if (f.wireType !== WireType.LengthDelimited || !f.bytes) continue;
    if (f.field === 4) {
      const m = decodeModelDetails(f.bytes);
      if (m) return m;
    }
    if (f.field === 1) {
      const runFields = safeDecodeFields(f.bytes);
      if (runFields) {
        for (const rf of runFields) {
          if (rf.field === 4 && rf.wireType === WireType.LengthDelimited && rf.bytes) {
            const m = decodeModelDetails(rf.bytes);
            if (m) return m;
          }
        }
      }
    }
  }
  return undefined;
}
