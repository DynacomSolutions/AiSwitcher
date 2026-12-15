/**
 * Zero-dependency protobuf wire codec and 5-byte gRPC frame codec for the
 * Gemini Live bidirectional stream (`google.gca.aicode.v1main`).
 *
 * Translates between standard Gemini Live WebSocket JSON messages (camelCase,
 * base64 `data` blobs) and `google.gca.aicode.v1main` protobuf payloads.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Maximum gRPC message size accepted from upstream (32 MiB). */
export const MAX_GRPC_FRAME_BYTES = 32 * 1024 * 1024;

// --- Protobuf wire primitives ------------------------------------------------

export const enum WireType {
  Varint = 0,
  Fixed64 = 1,
  LengthDelimited = 2,
  Fixed32 = 5,
}

export interface ProtoField {
  field: number;
  wireType: WireType;
  varint?: bigint;
  fixed64?: Uint8Array;
  fixed32?: Uint8Array;
  bytes?: Uint8Array;
}

/** Growing binary writer for protobuf messages. */
export class ProtoWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(initialCapacity = 128) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < need) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown;
  }

  writeRawVarint(value: number | bigint): void {
    let v = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
    if (v < 0n) {
      // Protobuf encodes negative int32/int64 as 64-bit two's complement varint.
      v = BigInt.asUintN(64, v);
    }
    this.ensure(10);
    while (v >= 0x80n) {
      this.buf[this.len++] = Number((v & 0x7fn) | 0x80n);
      v >>= 7n;
    }
    this.buf[this.len++] = Number(v);
  }

  writeTag(field: number, wireType: WireType): void {
    this.writeRawVarint((field << 3) | wireType);
  }

  writeVarint(field: number, value: number | bigint): void {
    this.writeTag(field, WireType.Varint);
    this.writeRawVarint(value);
  }

  writeBool(field: number, value: boolean): void {
    if (!value) return;
    this.writeTag(field, WireType.Varint);
    this.writeRawVarint(1);
  }

  writeBoolExplicit(field: number, value: boolean): void {
    this.writeTag(field, WireType.Varint);
    this.writeRawVarint(value ? 1 : 0);
  }

  writeFloat(field: number, value: number): void {
    this.writeTag(field, WireType.Fixed32);
    this.ensure(4);
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 4);
    view.setFloat32(0, value, true);
    this.len += 4;
  }

  writeDouble(field: number, value: number): void {
    this.writeTag(field, WireType.Fixed64);
    this.ensure(8);
    const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 8);
    view.setFloat64(0, value, true);
    this.len += 8;
  }

  writeBytes(field: number, bytes: Uint8Array): void {
    this.writeTag(field, WireType.LengthDelimited);
    this.writeRawVarint(bytes.byteLength);
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.len);
    this.len += bytes.byteLength;
  }

  writeString(field: number, value: string): void {
    if (value.length === 0) return;
    this.writeBytes(field, textEncoder.encode(value));
  }

  /** Writes an embedded message, even when empty (0-byte length-delimited). */
  writeMessage(field: number, bytes: Uint8Array): void {
    this.writeBytes(field, bytes);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/** Reads an unsigned base-128 varint from `buf` starting at `offset`. */
export function readVarint(buf: Uint8Array, offset: number): { value: bigint; nextOffset: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.byteLength) {
    const byte = buf[pos++]!;
    if (shift === 63n && byte > 1) throw new Error("protobuf varint overflow");
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, nextOffset: pos };
    shift += 7n;
    if (shift >= 70n) throw new Error("protobuf varint overflow");
  }
  throw new Error("truncated protobuf varint");
}

/** Decodes a protobuf message into a flat list of wire fields. */
export function decodeFields(buf: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.byteLength) {
    const tag = readVarint(buf, pos);
    pos = tag.nextOffset;
    const field = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n) as WireType;
    if (field <= 0) throw new Error("invalid protobuf field number");
    switch (wireType) {
      case WireType.Varint: {
        const v = readVarint(buf, pos);
        pos = v.nextOffset;
        fields.push({ field, wireType, varint: v.value });
        break;
      }
      case WireType.Fixed64: {
        if (pos + 8 > buf.byteLength) throw new Error("truncated protobuf fixed64");
        fields.push({ field, wireType, fixed64: buf.subarray(pos, pos + 8) });
        pos += 8;
        break;
      }
      case WireType.LengthDelimited: {
        const len = readVarint(buf, pos);
        pos = len.nextOffset;
        const size = Number(len.value);
        if (!Number.isSafeInteger(size) || size < 0 || pos + size > buf.byteLength) {
          throw new Error("truncated protobuf length-delimited field");
        }
        fields.push({ field, wireType, bytes: buf.subarray(pos, pos + size) });
        pos += size;
        break;
      }
      case WireType.Fixed32: {
        if (pos + 4 > buf.byteLength) throw new Error("truncated protobuf fixed32");
        fields.push({ field, wireType, fixed32: buf.subarray(pos, pos + 4) });
        pos += 4;
        break;
      }
      default:
        throw new Error(`unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

function decodePackedVarints(bytes: Uint8Array): bigint[] {
  const out: bigint[] = [];
  let pos = 0;
  while (pos < bytes.byteLength) {
    const v = readVarint(bytes, pos);
    pos = v.nextOffset;
    out.push(v.value);
  }
  return out;
}

function readFloat32(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, 4).getFloat32(0, true);
}

function readFloat64(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0, true);
}

function toSignedInt32(v: bigint): number {
  return Number(BigInt.asIntN(32, v));
}

function toSignedInt64(v: bigint): number {
  return Number(BigInt.asIntN(64, v));
}

// --- 5-byte gRPC framing -----------------------------------------------------

export interface GrpcFrame {
  compressed: boolean;
  payload: Uint8Array;
}

/** Encodes a single protobuf payload into a 5-byte length-prefixed gRPC frame. */
export function encodeGrpcFrame(payload: Uint8Array, compressed = false): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = compressed ? 1 : 0;
  const view = new DataView(out.buffer, out.byteOffset, 5);
  view.setUint32(1, payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

/** Stateful splitter that reassembles 5-byte gRPC frames across HTTP/2 DATA chunks. */
export class GrpcFrameSplitter {
  private buffer: Uint8Array = new Uint8Array(0);
  private readonly maxFrameBytes: number;

  constructor(maxFrameBytes = MAX_GRPC_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Uint8Array): GrpcFrame[] {
    if (chunk.byteLength === 0) return [];
    if (this.buffer.byteLength === 0) {
      this.buffer = chunk;
    } else {
      const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
      merged.set(this.buffer, 0);
      merged.set(chunk, this.buffer.byteLength);
      this.buffer = merged;
    }

    const frames: GrpcFrame[] = [];
    let offset = 0;
    while (this.buffer.byteLength - offset >= 5) {
      const flag = this.buffer[offset]!;
      if (flag !== 0 && flag !== 1) throw new Error(`invalid gRPC compression flag ${flag}`);
      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, 5);
      const length = view.getUint32(1, false);
      if (length > this.maxFrameBytes) throw new Error(`gRPC frame exceeds limit (${length} > ${this.maxFrameBytes})`);
      if (this.buffer.byteLength - offset < 5 + length) break;
      const payload = this.buffer.slice(offset + 5, offset + 5 + length);
      frames.push({ compressed: flag === 1, payload });
      offset += 5 + length;
    }
    this.buffer = offset === this.buffer.byteLength ? new Uint8Array(0) : this.buffer.slice(offset);
    return frames;
  }

  get bufferedBytes(): number {
    return this.buffer.byteLength;
  }
}

// --- JSON <-> Protobuf helpers -----------------------------------------------

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Reads either camelCase or snake_case property from a JSON object. */
function prop(obj: JsonObj, camel: string, snake?: string): unknown {
  if (Object.hasOwn(obj, camel) && obj[camel] !== undefined) return obj[camel];
  if (snake && Object.hasOwn(obj, snake) && obj[snake] !== undefined) return obj[snake];
  return undefined;
}

function base64ToBytes(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

// --- Enum tables -------------------------------------------------------------

const MODALITY_TO_NUM: Record<string, number> = {
  MODALITY_UNSPECIFIED: 0,
  TEXT: 1,
  IMAGE: 2,
  AUDIO: 3,
};

const MODALITY_FROM_NUM: Record<number, string> = {
  0: "MODALITY_UNSPECIFIED",
  1: "TEXT",
  2: "IMAGE",
  3: "AUDIO",
};

const SCHEMA_TYPE_TO_NUM: Record<string, number> = {
  TYPE_UNSPECIFIED: 0,
  STRING: 1,
  NUMBER: 2,
  INTEGER: 3,
  BOOLEAN: 4,
  ARRAY: 5,
  OBJECT: 6,
  NULL: 7,
};

const SCHEMA_TYPE_FROM_NUM: Record<number, string> = {
  0: "TYPE_UNSPECIFIED",
  1: "STRING",
  2: "NUMBER",
  3: "INTEGER",
  4: "BOOLEAN",
  5: "ARRAY",
  6: "OBJECT",
  7: "NULL",
};

const MEDIA_RESOLUTION_TO_NUM: Record<string, number> = {
  MEDIA_RESOLUTION_UNSPECIFIED: 0,
  MEDIA_RESOLUTION_LOW: 1,
  MEDIA_RESOLUTION_MEDIUM: 2,
  MEDIA_RESOLUTION_HIGH: 3,
};

const MEDIA_RESOLUTION_FROM_NUM: Record<number, string> = {
  0: "MEDIA_RESOLUTION_UNSPECIFIED",
  1: "MEDIA_RESOLUTION_LOW",
  2: "MEDIA_RESOLUTION_MEDIUM",
  3: "MEDIA_RESOLUTION_HIGH",
};

const ACTIVITY_HANDLING_TO_NUM: Record<string, number> = {
  ACTIVITY_HANDLING_UNSPECIFIED: 0,
  START_OF_ACTIVITY_INTERRUPTS: 1,
  NO_INTERRUPTION: 2,
};

const TURN_COVERAGE_TO_NUM: Record<string, number> = {
  TURN_COVERAGE_UNSPECIFIED: 0,
  TURN_INCLUDES_ONLY_ACTIVITY: 1,
  TURN_INCLUDES_ALL_INPUT: 2,
};

const START_SENSITIVITY_TO_NUM: Record<string, number> = {
  START_SENSITIVITY_UNSPECIFIED: 0,
  START_SENSITIVITY_HIGH: 1,
  START_SENSITIVITY_LOW: 2,
};

const END_SENSITIVITY_TO_NUM: Record<string, number> = {
  END_SENSITIVITY_UNSPECIFIED: 0,
  END_SENSITIVITY_HIGH: 1,
  END_SENSITIVITY_LOW: 2,
};

const FUNCTION_BEHAVIOR_TO_NUM: Record<string, number> = {
  UNSPECIFIED: 0,
  BLOCKING: 1,
  NON_BLOCKING: 2,
};

const SCHEDULING_TO_NUM: Record<string, number> = {
  SCHEDULING_UNSPECIFIED: 0,
  SILENT: 1,
  WHEN_IDLE: 2,
  INTERRUPT: 3,
};

const CODE_LANG_TO_NUM: Record<string, number> = {
  LANGUAGE_UNSPECIFIED: 0,
  PYTHON: 1,
};

const CODE_LANG_FROM_NUM: Record<number, string> = {
  0: "LANGUAGE_UNSPECIFIED",
  1: "PYTHON",
};

const CODE_OUTCOME_TO_NUM: Record<string, number> = {
  OUTCOME_UNSPECIFIED: 0,
  OUTCOME_OK: 1,
  OUTCOME_FAILED: 2,
  OUTCOME_DEADLINE_EXCEEDED: 3,
};

const CODE_OUTCOME_FROM_NUM: Record<number, string> = {
  0: "OUTCOME_UNSPECIFIED",
  1: "OUTCOME_OK",
  2: "OUTCOME_FAILED",
  3: "OUTCOME_DEADLINE_EXCEEDED",
};

const THINKING_LEVEL_TO_NUM: Record<string, number> = {
  THINKING_LEVEL_UNSPECIFIED: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  MINIMAL: 4,
};

const THINKING_LEVEL_FROM_NUM: Record<number, string> = {
  0: "THINKING_LEVEL_UNSPECIFIED",
  1: "LOW",
  2: "MEDIUM",
  3: "HIGH",
  4: "MINIMAL",
};

function enumNumber(value: unknown, table: Record<string, number>): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string") {
    const upper = value.toUpperCase();
    if (Object.hasOwn(table, upper)) return table[upper];
  }
  return undefined;
}

// --- google.protobuf.Struct / Value / ListValue ------------------------------

function encodeValue(value: unknown): Uint8Array {
  const w = new ProtoWriter();
  if (value === null || value === undefined) {
    w.writeVarint(1, 0); // null_value = NULL_VALUE
  } else if (typeof value === "number") {
    w.writeDouble(2, value);
  } else if (typeof value === "string") {
    // Use writeBytes so empty strings are preserved in Struct values.
    w.writeBytes(3, textEncoder.encode(value));
  } else if (typeof value === "boolean") {
    w.writeBoolExplicit(4, value);
  } else if (Array.isArray(value)) {
    const lw = new ProtoWriter();
    for (const item of value) lw.writeMessage(1, encodeValue(item));
    w.writeMessage(6, lw.finish());
  } else if (isObj(value)) {
    w.writeMessage(5, encodeStruct(value));
  }
  return w.finish();
}

function encodeStruct(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    const entry = new ProtoWriter();
    entry.writeBytes(1, textEncoder.encode(k));
    entry.writeMessage(2, encodeValue(v));
    w.writeMessage(1, entry.finish());
  }
  return w.finish();
}

function decodeValue(buf: Uint8Array): unknown {
  for (const f of decodeFields(buf)) {
    switch (f.field) {
      case 1:
        return null;
      case 2:
        if (f.fixed64) return readFloat64(f.fixed64);
        break;
      case 3:
        if (f.bytes) return textDecoder.decode(f.bytes);
        break;
      case 4:
        if (f.varint !== undefined) return f.varint !== 0n;
        break;
      case 5:
        if (f.bytes) return decodeStruct(f.bytes);
        break;
      case 6:
        if (f.bytes) return decodeListValue(f.bytes);
        break;
    }
  }
  return null;
}

function decodeListValue(buf: Uint8Array): unknown[] {
  const out: unknown[] = [];
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.bytes) out.push(decodeValue(f.bytes));
  }
  return out;
}

function decodeStruct(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  for (const f of decodeFields(buf)) {
    if (f.field !== 1 || !f.bytes) continue;
    let key = "";
    let val: unknown = null;
    for (const ef of decodeFields(f.bytes)) {
      if (ef.field === 1 && ef.bytes) key = textDecoder.decode(ef.bytes);
      else if (ef.field === 2 && ef.bytes) val = decodeValue(ef.bytes);
    }
    out[key] = val;
  }
  return out;
}

// --- google.protobuf.Duration ------------------------------------------------

function encodeDuration(value: unknown): Uint8Array {
  const w = new ProtoWriter();
  let seconds = 0;
  let nanos = 0;
  if (typeof value === "string") {
    const m = /^(-?\d+)(?:\.(\d+))?s$/.exec(value.trim());
    if (m) {
      seconds = Number(m[1]);
      if (m[2]) {
        const frac = m[2].slice(0, 9).padEnd(9, "0");
        nanos = Number(frac) * (seconds < 0 || value.trim().startsWith("-") ? -1 : 1);
      }
    }
  } else if (isObj(value)) {
    if (typeof value.seconds === "number") seconds = Math.trunc(value.seconds);
    if (typeof value.nanos === "number") nanos = Math.trunc(value.nanos);
  }
  if (seconds !== 0) w.writeVarint(1, seconds);
  if (nanos !== 0) w.writeVarint(2, nanos);
  return w.finish();
}

function decodeDuration(buf: Uint8Array): string {
  let seconds = 0;
  let nanos = 0;
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.varint !== undefined) seconds = toSignedInt64(f.varint);
    else if (f.field === 2 && f.varint !== undefined) nanos = toSignedInt32(f.varint);
  }
  if (nanos === 0) return `${seconds}s`;
  const sign = seconds < 0 || nanos < 0 ? "-" : "";
  const absSec = Math.abs(seconds);
  const absNanos = Math.abs(nanos).toString().padStart(9, "0").replace(/0+$/, "");
  return `${sign}${absSec}.${absNanos}s`;
}

// --- Shared Gemini message codecs --------------------------------------------

function encodeBlob(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const mimeType = prop(obj, "mimeType", "mime_type");
  if (typeof mimeType === "string" && mimeType.length > 0) w.writeString(1, mimeType);
  const data = obj.data;
  if (typeof data === "string" && data.length > 0) w.writeBytes(2, base64ToBytes(data));
  else if (data instanceof Uint8Array && data.byteLength > 0) w.writeBytes(2, data);
  return w.finish();
}

function decodeBlob(buf: Uint8Array): { mimeType?: string; data?: string; byteLength: number } {
  let mimeType: string | undefined;
  let data: string | undefined;
  let byteLength = 0;
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.bytes) mimeType = textDecoder.decode(f.bytes);
    else if (f.field === 2 && f.bytes) {
      byteLength = f.bytes.byteLength;
      data = bytesToBase64(f.bytes);
    }
  }
  return { ...(mimeType !== undefined ? { mimeType } : {}), ...(data !== undefined ? { data } : {}), byteLength };
}

function encodeFunctionCall(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  if (typeof obj.name === "string") w.writeString(1, obj.name);
  if (isObj(obj.args)) w.writeMessage(2, encodeStruct(obj.args));
  if (typeof obj.id === "string") w.writeString(3, obj.id);
  return w.finish();
}

function decodeFunctionCall(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.bytes) out.name = textDecoder.decode(f.bytes);
    else if (f.field === 2 && f.bytes) out.args = decodeStruct(f.bytes);
    else if (f.field === 3 && f.bytes) out.id = textDecoder.decode(f.bytes);
  }
  return out;
}

function encodeFunctionResponsePart(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const inlineData = prop(obj, "inlineData", "inline_data");
  if (isObj(inlineData)) {
    const bw = new ProtoWriter();
    const mimeType = prop(inlineData, "mimeType", "mime_type");
    if (typeof mimeType === "string" && mimeType.length > 0) bw.writeString(1, mimeType);
    const data = inlineData.data;
    if (typeof data === "string" && data.length > 0) bw.writeBytes(2, base64ToBytes(data));
    else if (data instanceof Uint8Array && data.byteLength > 0) bw.writeBytes(2, data);
    const displayName = prop(inlineData, "displayName", "display_name");
    if (typeof displayName === "string" && displayName.length > 0) bw.writeString(4, displayName);
    w.writeMessage(1, bw.finish());
  }
  const fileData = prop(obj, "fileData", "file_data");
  if (isObj(fileData)) {
    const fw = new ProtoWriter();
    const fileUri = prop(fileData, "fileUri", "file_uri");
    if (typeof fileUri === "string" && fileUri.length > 0) fw.writeString(1, fileUri);
    const mimeType = prop(fileData, "mimeType", "mime_type");
    if (typeof mimeType === "string" && mimeType.length > 0) fw.writeString(2, mimeType);
    const displayName = prop(fileData, "displayName", "display_name");
    if (typeof displayName === "string" && displayName.length > 0) fw.writeString(3, displayName);
    w.writeMessage(2, fw.finish());
  }
  return w.finish();
}

function decodeFunctionResponsePart(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.bytes) {
      const blob: JsonObj = {};
      for (const bf of decodeFields(f.bytes)) {
        if (bf.field === 1 && bf.bytes) blob.mimeType = textDecoder.decode(bf.bytes);
        else if (bf.field === 2 && bf.bytes) blob.data = bytesToBase64(bf.bytes);
        else if (bf.field === 4 && bf.bytes) blob.displayName = textDecoder.decode(bf.bytes);
      }
      out.inlineData = blob;
    } else if (f.field === 2 && f.bytes) {
      const fd: JsonObj = {};
      for (const ff of decodeFields(f.bytes)) {
        if (ff.field === 1 && ff.bytes) fd.fileUri = textDecoder.decode(ff.bytes);
        else if (ff.field === 2 && ff.bytes) fd.mimeType = textDecoder.decode(ff.bytes);
        else if (ff.field === 3 && ff.bytes) fd.displayName = textDecoder.decode(ff.bytes);
      }
      out.fileData = fd;
    }
  }
  return out;
}

function encodeFunctionResponse(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  if (typeof obj.name === "string") w.writeString(1, obj.name);
  if (isObj(obj.response)) w.writeMessage(2, encodeStruct(obj.response));
  if (typeof obj.id === "string") w.writeString(3, obj.id);
  if (Array.isArray(obj.parts)) {
    for (const p of obj.parts) {
      if (isObj(p)) w.writeMessage(4, encodeFunctionResponsePart(p));
    }
  }
  const sched = enumNumber(obj.scheduling, SCHEDULING_TO_NUM);
  if (sched !== undefined && sched !== 0) w.writeVarint(5, sched);
  return w.finish();
}

function decodeFunctionResponse(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  const parts: JsonObj[] = [];
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.bytes) out.name = textDecoder.decode(f.bytes);
    else if (f.field === 2 && f.bytes) out.response = decodeStruct(f.bytes);
    else if (f.field === 3 && f.bytes) out.id = textDecoder.decode(f.bytes);
    else if (f.field === 4 && f.bytes) parts.push(decodeFunctionResponsePart(f.bytes));
  }
  if (parts.length > 0) out.parts = parts;
  return out;
}

function encodePart(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  if (typeof obj.text === "string") w.writeBytes(1, textEncoder.encode(obj.text));
  const inlineData = prop(obj, "inlineData", "inline_data");
  if (isObj(inlineData)) w.writeMessage(2, encodeBlob(inlineData));
  const fileData = prop(obj, "fileData", "file_data");
  if (isObj(fileData)) {
    const fw = new ProtoWriter();
    const mimeType = prop(fileData, "mimeType", "mime_type");
    const fileUri = prop(fileData, "fileUri", "file_uri");
    if (typeof mimeType === "string") fw.writeString(1, mimeType);
    if (typeof fileUri === "string") fw.writeString(2, fileUri);
    w.writeMessage(3, fw.finish());
  }
  const functionCall = prop(obj, "functionCall", "function_call");
  if (isObj(functionCall)) w.writeMessage(4, encodeFunctionCall(functionCall));
  const functionResponse = prop(obj, "functionResponse", "function_response");
  if (isObj(functionResponse)) w.writeMessage(5, encodeFunctionResponse(functionResponse));
  const executableCode = prop(obj, "executableCode", "executable_code");
  if (isObj(executableCode)) {
    const cw = new ProtoWriter();
    const lang = enumNumber(executableCode.language, CODE_LANG_TO_NUM);
    if (lang !== undefined && lang !== 0) cw.writeVarint(1, lang);
    if (typeof executableCode.code === "string") cw.writeString(2, executableCode.code);
    w.writeMessage(6, cw.finish());
  }
  const codeResult = prop(obj, "codeExecutionResult", "code_execution_result");
  if (isObj(codeResult)) {
    const rw = new ProtoWriter();
    const outcome = enumNumber(codeResult.outcome, CODE_OUTCOME_TO_NUM);
    if (outcome !== undefined && outcome !== 0) rw.writeVarint(1, outcome);
    if (typeof codeResult.output === "string") rw.writeString(2, codeResult.output);
    w.writeMessage(7, rw.finish());
  }
  const videoMetadata = prop(obj, "videoMetadata", "video_metadata");
  if (isObj(videoMetadata)) {
    const vw = new ProtoWriter();
    const startOffset = prop(videoMetadata, "startOffset", "start_offset");
    if (startOffset !== undefined) vw.writeMessage(1, encodeDuration(startOffset));
    const endOffset = prop(videoMetadata, "endOffset", "end_offset");
    if (endOffset !== undefined) vw.writeMessage(2, encodeDuration(endOffset));
    if (typeof videoMetadata.fps === "number") vw.writeDouble(3, videoMetadata.fps);
    w.writeMessage(8, vw.finish());
  }
  if (typeof obj.thought === "boolean") w.writeBool(9, obj.thought);
  const thoughtSig = prop(obj, "thoughtSignature", "thought_signature");
  if (typeof thoughtSig === "string" && thoughtSig.length > 0) w.writeBytes(10, base64ToBytes(thoughtSig));
  return w.finish();
}

function decodePart(buf: Uint8Array): { part: JsonObj; audioBytes: number } {
  const part: JsonObj = {};
  let audioBytes = 0;
  for (const f of decodeFields(buf)) {
    switch (f.field) {
      case 1:
        if (f.bytes) part.text = textDecoder.decode(f.bytes);
        break;
      case 2:
        if (f.bytes) {
          const decoded = decodeBlob(f.bytes);
          const blob: JsonObj = {};
          if (decoded.mimeType !== undefined) blob.mimeType = decoded.mimeType;
          if (decoded.data !== undefined) blob.data = decoded.data;
          part.inlineData = blob;
          if ((decoded.mimeType ?? "").toLowerCase().startsWith("audio/")) audioBytes += decoded.byteLength;
        }
        break;
      case 3:
        if (f.bytes) {
          const fd: JsonObj = {};
          for (const ff of decodeFields(f.bytes)) {
            if (ff.field === 1 && ff.bytes) fd.mimeType = textDecoder.decode(ff.bytes);
            else if (ff.field === 2 && ff.bytes) fd.fileUri = textDecoder.decode(ff.bytes);
          }
          part.fileData = fd;
        }
        break;
      case 4:
        if (f.bytes) part.functionCall = decodeFunctionCall(f.bytes);
        break;
      case 5:
        if (f.bytes) part.functionResponse = decodeFunctionResponse(f.bytes);
        break;
      case 6:
        if (f.bytes) {
          const ec: JsonObj = {};
          for (const ef of decodeFields(f.bytes)) {
            if (ef.field === 1 && ef.varint !== undefined) ec.language = CODE_LANG_FROM_NUM[Number(ef.varint)] ?? Number(ef.varint);
            else if (ef.field === 2 && ef.bytes) ec.code = textDecoder.decode(ef.bytes);
          }
          part.executableCode = ec;
        }
        break;
      case 7:
        if (f.bytes) {
          const cr: JsonObj = {};
          for (const cf of decodeFields(f.bytes)) {
            if (cf.field === 1 && cf.varint !== undefined) cr.outcome = CODE_OUTCOME_FROM_NUM[Number(cf.varint)] ?? Number(cf.varint);
            else if (cf.field === 2 && cf.bytes) cr.output = textDecoder.decode(cf.bytes);
          }
          part.codeExecutionResult = cr;
        }
        break;
      case 8:
        if (f.bytes) {
          const vm: JsonObj = {};
          for (const vf of decodeFields(f.bytes)) {
            if (vf.field === 1 && vf.bytes) vm.startOffset = decodeDuration(vf.bytes);
            else if (vf.field === 2 && vf.bytes) vm.endOffset = decodeDuration(vf.bytes);
            else if (vf.field === 3 && vf.fixed64) vm.fps = readFloat64(vf.fixed64);
          }
          part.videoMetadata = vm;
        }
        break;
      case 9:
        if (f.varint !== undefined) part.thought = f.varint !== 0n;
        break;
      case 10:
        if (f.bytes) part.thoughtSignature = bytesToBase64(f.bytes);
        break;
    }
  }
  return { part, audioBytes };
}

function encodeContent(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  if (Array.isArray(obj.parts)) {
    for (const p of obj.parts) {
      if (isObj(p)) w.writeMessage(1, encodePart(p));
    }
  }
  if (typeof obj.role === "string" && obj.role.length > 0) w.writeString(2, obj.role);
  return w.finish();
}

function decodeContent(buf: Uint8Array): { content: JsonObj; audioBytes: number } {
  const parts: JsonObj[] = [];
  let role: string | undefined;
  let audioBytes = 0;
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.bytes) {
      const p = decodePart(f.bytes);
      parts.push(p.part);
      audioBytes += p.audioBytes;
    } else if (f.field === 2 && f.bytes) {
      role = textDecoder.decode(f.bytes);
    }
  }
  const content: JsonObj = {};
  if (role !== undefined) content.role = role;
  if (parts.length > 0) content.parts = parts;
  return { content, audioBytes };
}

function encodeSchema(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const type = enumNumber(obj.type, SCHEMA_TYPE_TO_NUM);
  if (type !== undefined && type !== 0) w.writeVarint(1, type);
  if (typeof obj.format === "string") w.writeString(2, obj.format);
  if (typeof obj.description === "string") w.writeString(3, obj.description);
  if (typeof obj.nullable === "boolean") w.writeBool(4, obj.nullable);
  if (Array.isArray(obj.enum)) {
    for (const e of obj.enum) if (typeof e === "string") w.writeString(5, e);
  }
  if (isObj(obj.items)) w.writeMessage(6, encodeSchema(obj.items));
  if (isObj(obj.properties)) {
    for (const [k, v] of Object.entries(obj.properties)) {
      if (!isObj(v)) continue;
      const entry = new ProtoWriter();
      entry.writeBytes(1, textEncoder.encode(k));
      entry.writeMessage(2, encodeSchema(v));
      w.writeMessage(7, entry.finish());
    }
  }
  if (Array.isArray(obj.required)) {
    for (const r of obj.required) if (typeof r === "string") w.writeString(8, r);
  }
  if (typeof obj.title === "string") w.writeString(15, obj.title);
  return w.finish();
}

function decodeSchema(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  const enums: string[] = [];
  const required: string[] = [];
  const properties: JsonObj = {};
  for (const f of decodeFields(buf)) {
    switch (f.field) {
      case 1:
        if (f.varint !== undefined) out.type = SCHEMA_TYPE_FROM_NUM[Number(f.varint)] ?? Number(f.varint);
        break;
      case 2:
        if (f.bytes) out.format = textDecoder.decode(f.bytes);
        break;
      case 3:
        if (f.bytes) out.description = textDecoder.decode(f.bytes);
        break;
      case 4:
        if (f.varint !== undefined) out.nullable = f.varint !== 0n;
        break;
      case 5:
        if (f.bytes) enums.push(textDecoder.decode(f.bytes));
        break;
      case 6:
        if (f.bytes) out.items = decodeSchema(f.bytes);
        break;
      case 7:
        if (f.bytes) {
          let key = "";
          let val: JsonObj = {};
          for (const ef of decodeFields(f.bytes)) {
            if (ef.field === 1 && ef.bytes) key = textDecoder.decode(ef.bytes);
            else if (ef.field === 2 && ef.bytes) val = decodeSchema(ef.bytes);
          }
          properties[key] = val;
        }
        break;
      case 8:
        if (f.bytes) required.push(textDecoder.decode(f.bytes));
        break;
      case 15:
        if (f.bytes) out.title = textDecoder.decode(f.bytes);
        break;
    }
  }
  if (enums.length > 0) out.enum = enums;
  if (Object.keys(properties).length > 0) out.properties = properties;
  if (required.length > 0) out.required = required;
  return out;
}

function encodeTool(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const decls = prop(obj, "functionDeclarations", "function_declarations");
  if (Array.isArray(decls)) {
    for (const d of decls) {
      if (!isObj(d)) continue;
      const dw = new ProtoWriter();
      if (typeof d.name === "string") dw.writeString(1, d.name);
      if (typeof d.description === "string") dw.writeString(2, d.description);
      if (isObj(d.parameters)) dw.writeMessage(3, encodeSchema(d.parameters));
      if (isObj(d.response)) dw.writeMessage(4, encodeSchema(d.response));
      const behavior = enumNumber(d.behavior, FUNCTION_BEHAVIOR_TO_NUM);
      if (behavior !== undefined && behavior !== 0) dw.writeVarint(5, behavior);
      const jsonSchema = prop(d, "parametersJsonSchema", "parameters_json_schema");
      if (jsonSchema !== undefined) dw.writeMessage(6, encodeValue(jsonSchema));
      w.writeMessage(1, dw.finish());
    }
  }
  const codeExec = prop(obj, "codeExecution", "code_execution");
  if (isObj(codeExec)) w.writeMessage(3, new Uint8Array(0));
  const googleSearch = prop(obj, "googleSearch", "google_search");
  if (isObj(googleSearch)) w.writeMessage(7, new Uint8Array(0));
  return w.finish();
}

function encodeGenerationConfig(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const candidateCount = prop(obj, "candidateCount", "candidate_count");
  if (typeof candidateCount === "number") w.writeVarint(1, Math.trunc(candidateCount));
  const stopSeqs = prop(obj, "stopSequences", "stop_sequences");
  if (Array.isArray(stopSeqs)) {
    for (const s of stopSeqs) if (typeof s === "string") w.writeString(2, s);
  }
  const maxOutputTokens = prop(obj, "maxOutputTokens", "max_output_tokens");
  if (typeof maxOutputTokens === "number") w.writeVarint(4, Math.trunc(maxOutputTokens));
  if (typeof obj.temperature === "number") w.writeFloat(5, obj.temperature);
  const topP = prop(obj, "topP", "top_p");
  if (typeof topP === "number") w.writeFloat(6, topP);
  const topK = prop(obj, "topK", "top_k");
  if (typeof topK === "number") w.writeFloat(7, topK);
  if (typeof obj.seed === "number") w.writeVarint(8, Math.trunc(obj.seed));
  const responseMimeType = prop(obj, "responseMimeType", "response_mime_type");
  if (typeof responseMimeType === "string") w.writeString(9, responseMimeType);
  const presencePenalty = prop(obj, "presencePenalty", "presence_penalty");
  if (typeof presencePenalty === "number") w.writeFloat(12, presencePenalty);
  const frequencyPenalty = prop(obj, "frequencyPenalty", "frequency_penalty");
  if (typeof frequencyPenalty === "number") w.writeFloat(13, frequencyPenalty);
  const thinkingConfig = prop(obj, "thinkingConfig", "thinking_config");
  if (isObj(thinkingConfig)) {
    const tw = new ProtoWriter();
    const includeThoughts = prop(thinkingConfig, "includeThoughts", "include_thoughts");
    if (typeof includeThoughts === "boolean") tw.writeBool(1, includeThoughts);
    const thinkingBudget = prop(thinkingConfig, "thinkingBudget", "thinking_budget");
    if (typeof thinkingBudget === "number") tw.writeVarint(2, Math.trunc(thinkingBudget));
    const thinkingLevel = enumNumber(prop(thinkingConfig, "thinkingLevel", "thinking_level"), THINKING_LEVEL_TO_NUM);
    if (thinkingLevel !== undefined && thinkingLevel !== 0) tw.writeVarint(3, thinkingLevel);
    w.writeMessage(14, tw.finish());
  }
  const modalities = prop(obj, "responseModalities", "response_modalities");
  if (Array.isArray(modalities)) {
    for (const m of modalities) {
      const n = enumNumber(m, MODALITY_TO_NUM);
      if (n !== undefined) w.writeVarint(17, n);
    }
  }
  const mediaResolution = enumNumber(prop(obj, "mediaResolution", "media_resolution"), MEDIA_RESOLUTION_TO_NUM);
  if (mediaResolution !== undefined && mediaResolution !== 0) w.writeVarint(18, mediaResolution);
  const affective = prop(obj, "enableAffectiveDialog", "enable_affective_dialog");
  if (typeof affective === "boolean") w.writeBool(24, affective);
  return w.finish();
}

function decodeGenerationConfig(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  const stopSequences: string[] = [];
  const modalities: string[] = [];
  for (const f of decodeFields(buf)) {
    switch (f.field) {
      case 1:
        if (f.varint !== undefined) out.candidateCount = toSignedInt32(f.varint);
        break;
      case 2:
        if (f.bytes) stopSequences.push(textDecoder.decode(f.bytes));
        break;
      case 4:
        if (f.varint !== undefined) out.maxOutputTokens = toSignedInt32(f.varint);
        break;
      case 5:
        if (f.fixed32) out.temperature = readFloat32(f.fixed32);
        break;
      case 6:
        if (f.fixed32) out.topP = readFloat32(f.fixed32);
        break;
      case 7:
        if (f.fixed32) out.topK = readFloat32(f.fixed32);
        break;
      case 8:
        if (f.varint !== undefined) out.seed = toSignedInt32(f.varint);
        break;
      case 9:
        if (f.bytes) out.responseMimeType = textDecoder.decode(f.bytes);
        break;
      case 12:
        if (f.fixed32) out.presencePenalty = readFloat32(f.fixed32);
        break;
      case 13:
        if (f.fixed32) out.frequencyPenalty = readFloat32(f.fixed32);
        break;
      case 14:
        if (f.bytes) {
          const tc: JsonObj = {};
          for (const tf of decodeFields(f.bytes)) {
            if (tf.field === 1 && tf.varint !== undefined) tc.includeThoughts = tf.varint !== 0n;
            else if (tf.field === 2 && tf.varint !== undefined) tc.thinkingBudget = toSignedInt32(tf.varint);
            else if (tf.field === 3 && tf.varint !== undefined) tc.thinkingLevel = THINKING_LEVEL_FROM_NUM[Number(tf.varint)] ?? Number(tf.varint);
          }
          out.thinkingConfig = tc;
        }
        break;
      case 17:
        if (f.varint !== undefined) {
          modalities.push(MODALITY_FROM_NUM[Number(f.varint)] ?? String(f.varint));
        } else if (f.bytes) {
          for (const v of decodePackedVarints(f.bytes)) {
            modalities.push(MODALITY_FROM_NUM[Number(v)] ?? String(v));
          }
        }
        break;
      case 18:
        if (f.varint !== undefined) {
          out.mediaResolution = MEDIA_RESOLUTION_FROM_NUM[Number(f.varint)] ?? Number(f.varint);
        }
        break;
      case 24:
        if (f.varint !== undefined) out.enableAffectiveDialog = f.varint !== 0n;
        break;
    }
  }
  if (stopSequences.length > 0) out.stopSequences = stopSequences;
  if (modalities.length > 0) out.responseModalities = modalities;
  return out;
}

function encodeRealtimeInputConfig(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const coverage = enumNumber(prop(obj, "turnCoverage", "turn_coverage"), TURN_COVERAGE_TO_NUM);
  if (coverage !== undefined && coverage !== 0) w.writeVarint(4, coverage);
  const aad = prop(obj, "automaticActivityDetection", "automatic_activity_detection");
  if (isObj(aad)) {
    const aw = new ProtoWriter();
    if (typeof aad.disabled === "boolean") aw.writeBool(1, aad.disabled);
    const startSens = enumNumber(prop(aad, "startOfSpeechSensitivity", "start_of_speech_sensitivity"), START_SENSITIVITY_TO_NUM);
    if (startSens !== undefined && startSens !== 0) aw.writeVarint(2, startSens);
    const prefixMs = prop(aad, "prefixPaddingMs", "prefix_padding_ms");
    if (typeof prefixMs === "number") aw.writeVarint(3, Math.trunc(prefixMs));
    const endSens = enumNumber(prop(aad, "endOfSpeechSensitivity", "end_of_speech_sensitivity"), END_SENSITIVITY_TO_NUM);
    if (endSens !== undefined && endSens !== 0) aw.writeVarint(4, endSens);
    const silenceMs = prop(aad, "silenceDurationMs", "silence_duration_ms");
    if (typeof silenceMs === "number") aw.writeVarint(5, Math.trunc(silenceMs));
    w.writeMessage(6, aw.finish());
  }
  const handling = enumNumber(prop(obj, "activityHandling", "activity_handling"), ACTIVITY_HANDLING_TO_NUM);
  if (handling !== undefined && handling !== 0) w.writeVarint(7, handling);
  return w.finish();
}

function encodeSetup(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  if (typeof obj.model === "string") w.writeString(1, obj.model);
  const genCfg = prop(obj, "generationConfig", "generation_config");
  if (isObj(genCfg)) w.writeMessage(2, encodeGenerationConfig(genCfg));
  const sysInstr = prop(obj, "systemInstruction", "system_instruction");
  if (isObj(sysInstr)) w.writeMessage(3, encodeContent(sysInstr));
  if (Array.isArray(obj.tools)) {
    for (const t of obj.tools) if (isObj(t)) w.writeMessage(4, encodeTool(t));
  }
  const rtCfg = prop(obj, "realtimeInputConfig", "realtime_input_config");
  if (isObj(rtCfg)) w.writeMessage(5, encodeRealtimeInputConfig(rtCfg));
  const resumption = prop(obj, "sessionResumption", "session_resumption");
  if (isObj(resumption)) {
    const rw = new ProtoWriter();
    if (typeof resumption.handle === "string") rw.writeString(1, resumption.handle);
    if (typeof resumption.transparent === "boolean") rw.writeBool(2, resumption.transparent);
    w.writeMessage(6, rw.finish());
  }
  const compression = prop(obj, "contextWindowCompression", "context_window_compression");
  if (isObj(compression)) {
    const cw = new ProtoWriter();
    const trigger = prop(compression, "triggerTokens", "trigger_tokens");
    if (typeof trigger === "number" || typeof trigger === "string") cw.writeVarint(1, BigInt(trigger));
    const sw = prop(compression, "slidingWindow", "sliding_window");
    if (isObj(sw)) {
      const sww = new ProtoWriter();
      const target = prop(sw, "targetTokens", "target_tokens");
      if (typeof target === "number" || typeof target === "string") sww.writeVarint(1, BigInt(target));
      cw.writeMessage(2, sww.finish());
    }
    w.writeMessage(7, cw.finish());
  }
  const inTrans = prop(obj, "inputAudioTranscription", "input_audio_transcription");
  if (isObj(inTrans)) w.writeMessage(8, new Uint8Array(0));
  const outTrans = prop(obj, "outputAudioTranscription", "output_audio_transcription");
  if (isObj(outTrans)) w.writeMessage(9, new Uint8Array(0));
  if (isObj(obj.proactivity)) {
    const pw = new ProtoWriter();
    const proactiveAudio = prop(obj.proactivity, "proactiveAudio", "proactive_audio");
    if (typeof proactiveAudio === "boolean") pw.writeBool(1, proactiveAudio);
    w.writeMessage(10, pw.finish());
  }
  return w.finish();
}

function decodeSetup(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  for (const f of decodeFields(buf)) {
    switch (f.field) {
      case 1:
        if (f.bytes) out.model = textDecoder.decode(f.bytes);
        break;
      case 2:
        if (f.bytes) out.generationConfig = decodeGenerationConfig(f.bytes);
        break;
      case 3:
        if (f.bytes) out.systemInstruction = decodeContent(f.bytes).content;
        break;
      case 6:
        if (f.bytes) {
          const sr: JsonObj = {};
          for (const sf of decodeFields(f.bytes)) {
            if (sf.field === 1 && sf.bytes) sr.handle = textDecoder.decode(sf.bytes);
            else if (sf.field === 2 && sf.varint !== undefined) sr.transparent = sf.varint !== 0n;
          }
          out.sessionResumption = sr;
        }
        break;
      case 7:
        if (f.bytes) {
          const cwc: JsonObj = {};
          for (const cf of decodeFields(f.bytes)) {
            if (cf.field === 1 && cf.varint !== undefined) {
              cwc.triggerTokens = Number(cf.varint);
            } else if (cf.field === 2 && cf.bytes) {
              const sw: JsonObj = {};
              for (const swf of decodeFields(cf.bytes)) {
                if (swf.field === 1 && swf.varint !== undefined) sw.targetTokens = Number(swf.varint);
              }
              cwc.slidingWindow = sw;
            }
          }
          out.contextWindowCompression = cwc;
        }
        break;
      case 8:
        out.inputAudioTranscription = {};
        break;
      case 9:
        out.outputAudioTranscription = {};
        break;
      case 10:
        if (f.bytes) {
          const pr: JsonObj = {};
          for (const pf of decodeFields(f.bytes)) {
            if (pf.field === 1 && pf.varint !== undefined) pr.proactiveAudio = pf.varint !== 0n;
          }
          out.proactivity = pr;
        }
        break;
    }
  }
  return out;
}

// --- ClientMessage encode / decode -------------------------------------------

export interface EncodedClientMessage {
  bytes: Uint8Array;
  kind: "setup" | "clientContent" | "realtimeInput" | "toolResponse" | "contextUpdate" | "unknown";
  model?: string;
  audioBytesIn: number;
}

/** Encodes a standard Gemini Live JSON client message into `BidiGenerateContentClientMessage` protobuf bytes. */
export function encodeClientMessage(msg: JsonObj): EncodedClientMessage {
  const w = new ProtoWriter();
  let kind: EncodedClientMessage["kind"] = "unknown";
  let model: string | undefined;
  let audioBytesIn = 0;

  const setup = msg.setup;
  if (isObj(setup)) {
    kind = "setup";
    if (typeof setup.model === "string") model = setup.model;
    w.writeMessage(1, encodeSetup(setup));
  }

  const clientContent = prop(msg, "clientContent", "client_content");
  if (isObj(clientContent)) {
    kind = "clientContent";
    const cw = new ProtoWriter();
    if (Array.isArray(clientContent.turns)) {
      for (const turn of clientContent.turns) {
        if (isObj(turn)) cw.writeMessage(1, encodeContent(turn));
      }
    }
    const turnComplete = prop(clientContent, "turnComplete", "turn_complete");
    if (typeof turnComplete === "boolean") cw.writeBool(2, turnComplete);
    w.writeMessage(2, cw.finish());
  }

  const realtimeInput = prop(msg, "realtimeInput", "realtime_input");
  if (isObj(realtimeInput)) {
    kind = "realtimeInput";
    const rw = new ProtoWriter();
    const audio = realtimeInput.audio;
    if (isObj(audio)) {
      const data = audio.data;
      if (typeof data === "string") audioBytesIn += base64ToBytes(data).byteLength;
      rw.writeMessage(1, encodeBlob(audio));
    }
    const audioStreamEnd = prop(realtimeInput, "audioStreamEnd", "audio_stream_end");
    if (typeof audioStreamEnd === "boolean") rw.writeBool(2, audioStreamEnd);
    const video = realtimeInput.video;
    if (isObj(video)) rw.writeMessage(3, encodeBlob(video));
    if (typeof realtimeInput.text === "string" && realtimeInput.text.length > 0) rw.writeString(4, realtimeInput.text);
    const activityStart = prop(realtimeInput, "activityStart", "activity_start");
    if (isObj(activityStart)) rw.writeMessage(5, new Uint8Array(0));
    const activityEnd = prop(realtimeInput, "activityEnd", "activity_end");
    if (isObj(activityEnd)) rw.writeMessage(6, new Uint8Array(0));
    // Compatibility with legacy Gemini Live JSON `mediaChunks` array.
    const mediaChunks = prop(realtimeInput, "mediaChunks", "media_chunks");
    if (Array.isArray(mediaChunks)) {
      for (const chunk of mediaChunks) {
        if (!isObj(chunk)) continue;
        const mime = String(prop(chunk, "mimeType", "mime_type") ?? "").toLowerCase();
        if (mime.startsWith("audio/")) {
          if (typeof chunk.data === "string") audioBytesIn += base64ToBytes(chunk.data).byteLength;
          rw.writeMessage(1, encodeBlob(chunk));
        } else {
          rw.writeMessage(3, encodeBlob(chunk));
        }
      }
    }
    w.writeMessage(3, rw.finish());
  }

  const toolResponse = prop(msg, "toolResponse", "tool_response");
  if (isObj(toolResponse)) {
    kind = "toolResponse";
    const tw = new ProtoWriter();
    const responses = prop(toolResponse, "functionResponses", "function_responses");
    if (Array.isArray(responses)) {
      for (const r of responses) {
        if (isObj(r)) tw.writeMessage(1, encodeFunctionResponse(r));
      }
    }
    w.writeMessage(4, tw.finish());
  }

  const messageId = prop(msg, "messageId", "message_id");
  if (typeof messageId === "string" && messageId.length > 0) w.writeString(5, messageId);

  const contextUpdate = prop(msg, "contextUpdate", "context_update");
  if (isObj(contextUpdate)) {
    if (kind === "unknown") kind = "contextUpdate";
    const cuw = new ProtoWriter();
    const asrList = prop(contextUpdate, "asrContext", "asr_context");
    if (Array.isArray(asrList)) {
      for (const item of asrList) {
        if (!isObj(item)) continue;
        const aw = new ProtoWriter();
        if (typeof item.text === "string" && item.text.length > 0) aw.writeString(1, item.text);
        const isFinal = prop(item, "isFinal", "is_final");
        if (typeof isFinal === "boolean") aw.writeBool(2, isFinal);
        const languageCode = prop(item, "languageCode", "language_code");
        if (typeof languageCode === "string" && languageCode.length > 0) aw.writeString(3, languageCode);
        cuw.writeMessage(5, aw.finish());
      }
    }
    w.writeMessage(6, cuw.finish());
  }

  return { bytes: w.finish(), kind, ...(model !== undefined ? { model } : {}), audioBytesIn };
}

/** Decodes a `BidiGenerateContentClientMessage` protobuf payload into camelCase JSON. */
export function decodeClientMessage(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  for (const f of decodeFields(buf)) {
    switch (f.field) {
      case 1:
        if (f.bytes) out.setup = decodeSetup(f.bytes);
        break;
      case 2:
        if (f.bytes) {
          const cc: JsonObj = {};
          const turns: JsonObj[] = [];
          for (const cf of decodeFields(f.bytes)) {
            if (cf.field === 1 && cf.bytes) turns.push(decodeContent(cf.bytes).content);
            else if (cf.field === 2 && cf.varint !== undefined) cc.turnComplete = cf.varint !== 0n;
          }
          if (turns.length > 0) cc.turns = turns;
          out.clientContent = cc;
        }
        break;
      case 3:
        if (f.bytes) {
          const ri: JsonObj = {};
          for (const rf of decodeFields(f.bytes)) {
            if (rf.field === 1 && rf.bytes) {
              const b = decodeBlob(rf.bytes);
              ri.audio = { ...(b.mimeType !== undefined ? { mimeType: b.mimeType } : {}), ...(b.data !== undefined ? { data: b.data } : {}) };
            } else if (rf.field === 2 && rf.varint !== undefined) {
              ri.audioStreamEnd = rf.varint !== 0n;
            } else if (rf.field === 3 && rf.bytes) {
              const b = decodeBlob(rf.bytes);
              ri.video = { ...(b.mimeType !== undefined ? { mimeType: b.mimeType } : {}), ...(b.data !== undefined ? { data: b.data } : {}) };
            } else if (rf.field === 4 && rf.bytes) {
              ri.text = textDecoder.decode(rf.bytes);
            } else if (rf.field === 5) {
              ri.activityStart = {};
            } else if (rf.field === 6) {
              ri.activityEnd = {};
            }
          }
          out.realtimeInput = ri;
        }
        break;
      case 4:
        if (f.bytes) {
          const responses: JsonObj[] = [];
          for (const tf of decodeFields(f.bytes)) {
            if (tf.field === 1 && tf.bytes) responses.push(decodeFunctionResponse(tf.bytes));
          }
          out.toolResponse = { functionResponses: responses };
        }
        break;
      case 5:
        if (f.bytes) out.messageId = textDecoder.decode(f.bytes);
        break;
      case 6:
        if (f.bytes) {
          const asrContext: JsonObj[] = [];
          for (const cf of decodeFields(f.bytes)) {
            if (cf.field === 5 && cf.bytes) {
              const item: JsonObj = {};
              for (const af of decodeFields(cf.bytes)) {
                if (af.field === 1 && af.bytes) item.text = textDecoder.decode(af.bytes);
                else if (af.field === 2 && af.varint !== undefined) item.isFinal = af.varint !== 0n;
                else if (af.field === 3 && af.bytes) item.languageCode = textDecoder.decode(af.bytes);
              }
              asrContext.push(item);
            }
          }
          out.contextUpdate = asrContext.length > 0 ? { asrContext } : {};
        }
        break;
    }
  }
  return out;
}

// --- ServerMessage encode / decode -------------------------------------------

export interface GeminiLiveModalityTokenCount {
  modality: string;
  tokenCount: number;
}

export interface GeminiLiveUsageMetadata {
  promptTokenCount?: number;
  responseTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
  toolUsePromptTokenCount?: number;
  thoughtsTokenCount?: number;
  promptTokensDetails?: GeminiLiveModalityTokenCount[];
  responseTokensDetails?: GeminiLiveModalityTokenCount[];
  cacheTokensDetails?: GeminiLiveModalityTokenCount[];
}

export interface DecodedServerMessage {
  json: JsonObj;
  isSetupComplete: boolean;
  isTurnComplete: boolean;
  audioBytesOut: number;
  usageMetadata?: GeminiLiveUsageMetadata;
}

const MEDIA_MODALITY_TO_NUM: Record<string, number> = {
  MODALITY_UNSPECIFIED: 0,
  TEXT: 1,
  IMAGE: 2,
  VIDEO: 3,
  AUDIO: 4,
  DOCUMENT: 5,
};

const MEDIA_MODALITY_FROM_NUM: Record<number, string> = {
  0: "MODALITY_UNSPECIFIED",
  1: "TEXT",
  2: "IMAGE",
  3: "VIDEO",
  4: "AUDIO",
  5: "DOCUMENT",
};

function nonNegIntFromBigInt(v: bigint): number | undefined {
  const n = toSignedInt32(v);
  return n >= 0 ? n : undefined;
}

function decodeModalityTokenCount(buf: Uint8Array): GeminiLiveModalityTokenCount | undefined {
  let modality = "MODALITY_UNSPECIFIED";
  let tokenCount: number | undefined;
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.varint !== undefined) {
      const code = Number(f.varint);
      modality = MEDIA_MODALITY_FROM_NUM[code] ?? String(code);
    } else if (f.field === 2 && f.varint !== undefined) {
      tokenCount = nonNegIntFromBigInt(f.varint);
    }
  }
  if (tokenCount === undefined) return undefined;
  return { modality, tokenCount };
}

function encodeModalityTokenCount(item: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const mod = enumNumber(item.modality, MEDIA_MODALITY_TO_NUM);
  if (mod !== undefined && mod !== 0) w.writeVarint(1, mod);
  const count = prop(item, "tokenCount", "token_count");
  if (typeof count === "number" && Number.isFinite(count) && count >= 0) w.writeVarint(2, Math.floor(count));
  return w.finish();
}

function decodeUsageMetadata(buf: Uint8Array): GeminiLiveUsageMetadata {
  const out: GeminiLiveUsageMetadata = {};
  const promptDetails: GeminiLiveModalityTokenCount[] = [];
  const responseDetails: GeminiLiveModalityTokenCount[] = [];
  const cacheDetails: GeminiLiveModalityTokenCount[] = [];
  for (const f of decodeFields(buf)) {
    switch (f.field) {
      case 1:
        if (f.varint !== undefined) {
          const n = nonNegIntFromBigInt(f.varint);
          if (n !== undefined) out.promptTokenCount = n;
        }
        break;
      case 2:
        if (f.varint !== undefined) {
          const n = nonNegIntFromBigInt(f.varint);
          if (n !== undefined) out.responseTokenCount = n;
        }
        break;
      case 3:
        if (f.varint !== undefined) {
          const n = nonNegIntFromBigInt(f.varint);
          if (n !== undefined) out.totalTokenCount = n;
        }
        break;
      case 4:
        if (f.varint !== undefined) {
          const n = nonNegIntFromBigInt(f.varint);
          if (n !== undefined) out.cachedContentTokenCount = n;
        }
        break;
      case 5:
        if (f.varint !== undefined && out.cachedContentTokenCount === undefined) {
          const n = nonNegIntFromBigInt(f.varint);
          if (n !== undefined) out.cachedContentTokenCount = n;
        }
        break;
      case 8:
        if (f.varint !== undefined) {
          const n = nonNegIntFromBigInt(f.varint);
          if (n !== undefined) out.toolUsePromptTokenCount = n;
        }
        break;
      case 9:
        if (f.bytes) {
          const item = decodeModalityTokenCount(f.bytes);
          if (item) promptDetails.push(item);
        }
        break;
      case 10:
        if (f.varint !== undefined) {
          const n = nonNegIntFromBigInt(f.varint);
          if (n !== undefined) out.thoughtsTokenCount = n;
        } else if (f.bytes) {
          const item = decodeModalityTokenCount(f.bytes);
          if (item) cacheDetails.push(item);
        }
        break;
      case 11:
        if (f.bytes) {
          const item = decodeModalityTokenCount(f.bytes);
          if (item) responseDetails.push(item);
        }
        break;
    }
  }
  if (promptDetails.length > 0) out.promptTokensDetails = promptDetails;
  if (responseDetails.length > 0) out.responseTokensDetails = responseDetails;
  if (cacheDetails.length > 0) out.cacheTokensDetails = cacheDetails;
  return out;
}

function encodeUsageMetadata(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const writeInt = (field: number, camel: string, snake: string): void => {
    const v = prop(obj, camel, snake);
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) w.writeVarint(field, Math.floor(v));
  };
  writeInt(1, "promptTokenCount", "prompt_token_count");
  const respCount = prop(obj, "responseTokenCount", "response_token_count") ?? prop(obj, "candidatesTokenCount", "candidates_token_count");
  if (typeof respCount === "number" && Number.isFinite(respCount) && respCount >= 0) w.writeVarint(2, Math.floor(respCount));
  writeInt(3, "totalTokenCount", "total_token_count");
  writeInt(4, "cachedContentTokenCount", "cached_content_token_count");
  writeInt(8, "toolUsePromptTokenCount", "tool_use_prompt_token_count");
  const promptDetails = prop(obj, "promptTokensDetails", "prompt_tokens_details");
  if (Array.isArray(promptDetails)) {
    for (const item of promptDetails) if (isObj(item)) w.writeMessage(9, encodeModalityTokenCount(item));
  }
  writeInt(10, "thoughtsTokenCount", "thoughts_token_count");
  const cacheDetails = prop(obj, "cacheTokensDetails", "cache_tokens_details");
  if (Array.isArray(cacheDetails)) {
    for (const item of cacheDetails) if (isObj(item)) w.writeMessage(10, encodeModalityTokenCount(item));
  }
  const responseDetails = prop(obj, "responseTokensDetails", "response_tokens_details") ?? prop(obj, "candidatesTokensDetails", "candidates_tokens_details");
  if (Array.isArray(responseDetails)) {
    for (const item of responseDetails) if (isObj(item)) w.writeMessage(11, encodeModalityTokenCount(item));
  }
  return w.finish();
}

function decodeTranscription(buf: Uint8Array): JsonObj {
  const out: JsonObj = {};
  for (const f of decodeFields(buf)) {
    if (f.field === 1 && f.bytes) out.text = textDecoder.decode(f.bytes);
    else if (f.field === 2 && f.varint !== undefined) out.finished = f.varint !== 0n;
  }
  return out;
}

function encodeTranscription(obj: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  if (typeof obj.text === "string") w.writeString(1, obj.text);
  if (typeof obj.finished === "boolean") w.writeBool(2, obj.finished);
  return w.finish();
}

/** Decodes a `BidiGenerateContentServerMessage` protobuf payload into standard camelCase Gemini Live JSON. */
export function decodeServerMessage(buf: Uint8Array): DecodedServerMessage {
  const json: JsonObj = {};
  let isSetupComplete = false;
  let isTurnComplete = false;
  let audioBytesOut = 0;
  let usageMetadata: GeminiLiveUsageMetadata | undefined;

  for (const f of decodeFields(buf)) {
    switch (f.field) {
      case 1:
        json.setupComplete = {};
        isSetupComplete = true;
        break;
      case 2:
        if (f.bytes) {
          const sc: JsonObj = {};
          for (const sf of decodeFields(f.bytes)) {
            switch (sf.field) {
              case 1:
                if (sf.bytes) {
                  const decoded = decodeContent(sf.bytes);
                  sc.modelTurn = decoded.content;
                  audioBytesOut += decoded.audioBytes;
                }
                break;
              case 2:
                if (sf.varint !== undefined) sc.generationComplete = sf.varint !== 0n;
                break;
              case 3:
                if (sf.varint !== undefined) {
                  sc.turnComplete = sf.varint !== 0n;
                  if (sf.varint !== 0n) isTurnComplete = true;
                }
                break;
              case 4:
                if (sf.varint !== undefined) sc.interrupted = sf.varint !== 0n;
                break;
              case 6:
                if (sf.bytes) sc.inputTranscription = decodeTranscription(sf.bytes);
                break;
              case 7:
                if (sf.bytes) sc.outputTranscription = decodeTranscription(sf.bytes);
                break;
              case 10:
                if (sf.varint !== undefined) sc.waitingForInput = sf.varint !== 0n;
                break;
            }
          }
          json.serverContent = sc;
        }
        break;
      case 3:
        if (f.bytes) {
          const calls: JsonObj[] = [];
          for (const tf of decodeFields(f.bytes)) {
            if (tf.field === 1 && tf.bytes) calls.push(decodeFunctionCall(tf.bytes));
          }
          json.toolCall = { functionCalls: calls };
        }
        break;
      case 4:
        if (f.bytes) {
          const ids: string[] = [];
          for (const tf of decodeFields(f.bytes)) {
            if (tf.field === 1 && tf.bytes) ids.push(textDecoder.decode(tf.bytes));
          }
          json.toolCallCancellation = { ids };
        }
        break;
      case 5:
        if (f.bytes) {
          const ga: JsonObj = {};
          for (const gf of decodeFields(f.bytes)) {
            if (gf.field === 1 && gf.bytes) ga.timeLeft = decodeDuration(gf.bytes);
          }
          json.goAway = ga;
        }
        break;
      case 6:
        if (f.bytes) {
          const sru: JsonObj = {};
          for (const sf of decodeFields(f.bytes)) {
            if (sf.field === 1 && sf.bytes) sru.newHandle = textDecoder.decode(sf.bytes);
            else if (sf.field === 2 && sf.varint !== undefined) sru.resumable = sf.varint !== 0n;
          }
          json.sessionResumptionUpdate = sru;
        }
        break;
      case 7:
      case 9:
      case 10:
        if (f.bytes && usageMetadata === undefined) {
          const meta = decodeUsageMetadata(f.bytes);
          if (Object.keys(meta).length > 0) {
            usageMetadata = meta;
            json.usageMetadata = { ...meta };
          }
        }
        break;
    }
  }

  return { json, isSetupComplete, isTurnComplete, audioBytesOut, ...(usageMetadata ? { usageMetadata } : {}) };
}

/** Encodes a `BidiGenerateContentServerMessage` JSON object into protobuf bytes (used for round-trip tests and mock gRPC servers). */
export function encodeServerMessage(msg: JsonObj): Uint8Array {
  const w = new ProtoWriter();
  const setupComplete = prop(msg, "setupComplete", "setup_complete");
  if (isObj(setupComplete)) w.writeMessage(1, new Uint8Array(0));

  const serverContent = prop(msg, "serverContent", "server_content");
  if (isObj(serverContent)) {
    const sw = new ProtoWriter();
    const modelTurn = prop(serverContent, "modelTurn", "model_turn");
    if (isObj(modelTurn)) sw.writeMessage(1, encodeContent(modelTurn));
    const genComplete = prop(serverContent, "generationComplete", "generation_complete");
    if (typeof genComplete === "boolean") sw.writeBool(2, genComplete);
    const turnComplete = prop(serverContent, "turnComplete", "turn_complete");
    if (typeof turnComplete === "boolean") sw.writeBool(3, turnComplete);
    if (typeof serverContent.interrupted === "boolean") sw.writeBool(4, serverContent.interrupted);
    const inTrans = prop(serverContent, "inputTranscription", "input_transcription");
    if (isObj(inTrans)) sw.writeMessage(6, encodeTranscription(inTrans));
    const outTrans = prop(serverContent, "outputTranscription", "output_transcription");
    if (isObj(outTrans)) sw.writeMessage(7, encodeTranscription(outTrans));
    const waiting = prop(serverContent, "waitingForInput", "waiting_for_input");
    if (typeof waiting === "boolean") sw.writeBool(10, waiting);
    w.writeMessage(2, sw.finish());
  }

  const toolCall = prop(msg, "toolCall", "tool_call");
  if (isObj(toolCall)) {
    const tw = new ProtoWriter();
    const calls = prop(toolCall, "functionCalls", "function_calls");
    if (Array.isArray(calls)) {
      for (const c of calls) if (isObj(c)) tw.writeMessage(1, encodeFunctionCall(c));
    }
    w.writeMessage(3, tw.finish());
  }

  const cancel = prop(msg, "toolCallCancellation", "tool_call_cancellation");
  if (isObj(cancel)) {
    const cw = new ProtoWriter();
    if (Array.isArray(cancel.ids)) {
      for (const id of cancel.ids) if (typeof id === "string") cw.writeString(1, id);
    }
    w.writeMessage(4, cw.finish());
  }

  const goAway = prop(msg, "goAway", "go_away");
  if (isObj(goAway)) {
    const gw = new ProtoWriter();
    const timeLeft = prop(goAway, "timeLeft", "time_left");
    if (timeLeft !== undefined) gw.writeMessage(1, encodeDuration(timeLeft));
    w.writeMessage(5, gw.finish());
  }

  const sru = prop(msg, "sessionResumptionUpdate", "session_resumption_update");
  if (isObj(sru)) {
    const sw = new ProtoWriter();
    const newHandle = prop(sru, "newHandle", "new_handle");
    if (typeof newHandle === "string") sw.writeString(1, newHandle);
    if (typeof sru.resumable === "boolean") sw.writeBool(2, sru.resumable);
    w.writeMessage(6, sw.finish());
  }

  const usageMetadata = prop(msg, "usageMetadata", "usage_metadata");
  if (isObj(usageMetadata)) {
    w.writeMessage(7, encodeUsageMetadata(usageMetadata));
  }

  return w.finish();
}

// --- Antigravity StreamVoice (JetskiRemoteAgentProxyService) -----------------

export const STREAM_VOICE_BACKEND_LOCAL = 1;
export const STREAM_VOICE_BACKEND_REMOTE_AICODE = 2;

export const STREAM_VOICE_STATE = {
  UNSPECIFIED: 0,
  STARTING: 1,
  LISTENING: 2,
  RETRYING: 3,
  STOPPING: 4,
  FAILED: 5,
} as const;

export const STREAM_VOICE_STATE_NAME: Record<number, string> = {
  0: "UNSPECIFIED",
  1: "STARTING",
  2: "LISTENING",
  3: "RETRYING",
  4: "STOPPING",
  5: "FAILED",
};

export const STREAM_VOICE_LS_METHOD = {
  UNSPECIFIED: 0,
  STREAM_AGENT_STATE_UPDATES: 1,
  SEND_USER_CASCADE_MESSAGE: 2,
  CANCEL_CASCADE_INVOCATION: 3,
  HANDLE_CASCADE_USER_INTERACTION: 4,
  GET_CASCADE_MODEL_CONFIG_DATA: 5,
} as const;

export const STREAM_VOICE_LS_METHOD_NAME: Record<number, string> = {
  0: "METHOD_UNSPECIFIED",
  1: "STREAM_AGENT_STATE_UPDATES",
  2: "SEND_USER_CASCADE_MESSAGE",
  3: "CANCEL_CASCADE_INVOCATION",
  4: "HANDLE_CASCADE_USER_INTERACTION",
  5: "GET_CASCADE_MODEL_CONFIG_DATA",
};

export const STREAM_VOICE_FAILURE_REASON_NAME: Record<number, string> = {
  0: "FAILURE_REASON_UNSPECIFIED",
  1: "SERVER_UNAVAILABLE",
  2: "THROTTLED",
  3: "SETUP_STALLED",
  4: "CONNECTION_FAILED",
  5: "ACCESS_DENIED",
  6: "TIMEOUT",
  7: "OTHER",
  8: "VOICE_STALLED",
  9: "CONVERSATION_GONE",
};

export interface StreamVoiceRuntimeEnvironment {
  host?: string;
  binary?: string;
  viewportWidthCohort?: string;
  userCohort?: string;
  os?: string;
  environmentType?: string;
  identityType?: string;
}

export interface StreamVoiceSetupOptions {
  cascadeId: string;
  voice?: string;
  sampleRateHertz?: number;
  planModel?: number;
  playbackSpeed?: number;
  sendsUserTranscript?: boolean;
  runtimeEnvironment?: StreamVoiceRuntimeEnvironment;
  clientVersion?: string;
  languageServerVersion?: string;
  backend?: number;
  variant?: string;
  speakProgress?: boolean;
  callId: string;
  hostedOnProxy?: boolean;
  agentName?: string;
  personaInstructions?: string;
}

function encodeRuntimeEnvironment(env: StreamVoiceRuntimeEnvironment): Uint8Array {
  const w = new ProtoWriter();
  if (env.host) w.writeString(1, env.host);
  if (env.binary) w.writeString(2, env.binary);
  if (env.viewportWidthCohort) w.writeString(3, env.viewportWidthCohort);
  if (env.userCohort) w.writeString(4, env.userCohort);
  if (env.os) w.writeString(5, env.os);
  if (env.environmentType) w.writeString(6, env.environmentType);
  if (env.identityType) w.writeString(7, env.identityType);
  return w.finish();
}

function decodeRuntimeEnvironment(buf: Uint8Array): StreamVoiceRuntimeEnvironment {
  const out: StreamVoiceRuntimeEnvironment = {};
  for (const f of decodeFields(buf)) {
    if (!f.bytes) continue;
    if (f.field === 1) out.host = textDecoder.decode(f.bytes);
    else if (f.field === 2) out.binary = textDecoder.decode(f.bytes);
    else if (f.field === 3) out.viewportWidthCohort = textDecoder.decode(f.bytes);
    else if (f.field === 4) out.userCohort = textDecoder.decode(f.bytes);
    else if (f.field === 5) out.os = textDecoder.decode(f.bytes);
    else if (f.field === 6) out.environmentType = textDecoder.decode(f.bytes);
    else if (f.field === 7) out.identityType = textDecoder.decode(f.bytes);
  }
  return out;
}

/** Encodes `StreamVoiceRequest { message: VoiceClientMessage { setup } }`. */
export function encodeStreamVoiceSetup(opts: StreamVoiceSetupOptions): Uint8Array {
  const sw = new ProtoWriter();
  if (opts.cascadeId) sw.writeString(1, opts.cascadeId);
  if (opts.voice) sw.writeString(2, opts.voice);
  if (opts.sampleRateHertz && opts.sampleRateHertz > 0) sw.writeVarint(3, opts.sampleRateHertz);
  if (opts.planModel !== undefined && opts.planModel !== 0) sw.writeVarint(4, opts.planModel);
  if (opts.playbackSpeed !== undefined && opts.playbackSpeed > 0) sw.writeDouble(5, opts.playbackSpeed);
  if (opts.sendsUserTranscript) sw.writeBool(6, true);
  if (opts.runtimeEnvironment) {
    const envBytes = encodeRuntimeEnvironment(opts.runtimeEnvironment);
    if (envBytes.byteLength > 0) sw.writeMessage(7, envBytes);
  }
  if (opts.clientVersion) sw.writeString(8, opts.clientVersion);
  if (opts.languageServerVersion) sw.writeString(9, opts.languageServerVersion);
  if (opts.backend !== undefined && opts.backend !== 0) sw.writeVarint(10, opts.backend);
  if (opts.variant) sw.writeString(11, opts.variant);
  if (opts.speakProgress !== undefined) sw.writeBoolExplicit(12, opts.speakProgress);
  if (opts.callId) sw.writeString(15, opts.callId);
  if (opts.hostedOnProxy) sw.writeBool(16, true);
  if (opts.agentName) sw.writeString(20, opts.agentName);
  if (opts.personaInstructions) sw.writeString(21, opts.personaInstructions);

  const cw = new ProtoWriter();
  cw.writeMessage(1, sw.finish());

  const rw = new ProtoWriter();
  rw.writeMessage(1, cw.finish());
  return rw.finish();
}

/** Encodes `StreamVoiceRequest { message: VoiceClientMessage { mic_audio, mic_seq } }`. */
export function encodeStreamVoiceMicAudio(pcmBytes: Uint8Array, micSeq: number): Uint8Array {
  const cw = new ProtoWriter();
  cw.writeBytes(2, pcmBytes);
  if (micSeq > 0) cw.writeVarint(7, micSeq);

  const rw = new ProtoWriter();
  rw.writeMessage(1, cw.finish());
  return rw.finish();
}

/** Encodes `StreamVoiceRequest { message: VoiceClientMessage { user_transcript } }`. */
export function encodeStreamVoiceUserTranscript(text: string, isFinal = true): Uint8Array {
  const tw = new ProtoWriter();
  if (text) tw.writeString(1, text);
  if (isFinal) tw.writeBool(2, true);

  const cw = new ProtoWriter();
  cw.writeMessage(5, tw.finish());

  const rw = new ProtoWriter();
  rw.writeMessage(1, cw.finish());
  return rw.finish();
}

/** Encodes `StreamVoiceRequest { message: VoiceClientMessage { language_server_reply { call_id, response } } }`. */
export function encodeStreamVoiceLanguageServerResponse(
  callId: number | bigint,
  responseBytes: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const lw = new ProtoWriter();
  lw.writeVarint(1, callId);
  lw.writeBytes(2, responseBytes);

  const cw = new ProtoWriter();
  cw.writeMessage(4, lw.finish());

  const rw = new ProtoWriter();
  rw.writeMessage(1, cw.finish());
  return rw.finish();
}

/** Encodes `StreamVoiceRequest { message: VoiceClientMessage { language_server_reply { call_id, end } } }`. */
export function encodeStreamVoiceLanguageServerReply(
  callId: number | bigint,
  statusCode = 0,
  statusMessage = "",
): Uint8Array {
  const st = new ProtoWriter();
  if (statusCode !== 0) st.writeVarint(1, statusCode);
  if (statusMessage) st.writeString(2, statusMessage);

  const lw = new ProtoWriter();
  lw.writeVarint(1, callId);
  lw.writeMessage(3, st.finish());

  const cw = new ProtoWriter();
  cw.writeMessage(4, lw.finish());

  const rw = new ProtoWriter();
  rw.writeMessage(1, cw.finish());
  return rw.finish();
}

export interface DecodedStreamVoiceRequest {
  setup?: {
    cascadeId?: string;
    voice?: string;
    sampleRateHertz?: number;
    planModel?: number;
    playbackSpeed?: number;
    sendsUserTranscript?: boolean;
    runtimeEnvironment?: StreamVoiceRuntimeEnvironment;
    clientVersion?: string;
    languageServerVersion?: string;
    backend?: number;
    variant?: string;
    speakProgress?: boolean;
    callId?: string;
    hostedOnProxy?: boolean;
    agentName?: string;
    personaInstructions?: string;
  };
  micAudio?: Uint8Array;
  micSeq?: number;
  userTranscript?: { text?: string; isFinal?: boolean };
  languageServerReply?: {
    callId?: number;
    response?: Uint8Array;
    hasEnd?: boolean;
    statusCode?: number;
    statusMessage?: string;
  };
}

/** Decodes `StreamVoiceRequest` protobuf bytes (for round-trip tests and mock gRPC servers). */
export function decodeStreamVoiceRequest(buf: Uint8Array): DecodedStreamVoiceRequest {
  const out: DecodedStreamVoiceRequest = {};
  for (const rf of decodeFields(buf)) {
    if (rf.field !== 1 || !rf.bytes) continue;
    for (const cf of decodeFields(rf.bytes)) {
      switch (cf.field) {
        case 1:
          if (cf.bytes) {
            const setup: NonNullable<DecodedStreamVoiceRequest["setup"]> = {};
            for (const sf of decodeFields(cf.bytes)) {
              if (sf.field === 1 && sf.bytes) setup.cascadeId = textDecoder.decode(sf.bytes);
              else if (sf.field === 2 && sf.bytes) setup.voice = textDecoder.decode(sf.bytes);
              else if (sf.field === 3 && sf.varint !== undefined) setup.sampleRateHertz = toSignedInt32(sf.varint);
              else if (sf.field === 4 && sf.varint !== undefined) setup.planModel = toSignedInt32(sf.varint);
              else if (sf.field === 5 && sf.fixed64) setup.playbackSpeed = readFloat64(sf.fixed64);
              else if (sf.field === 6 && sf.varint !== undefined) setup.sendsUserTranscript = sf.varint !== 0n;
              else if (sf.field === 7 && sf.bytes) setup.runtimeEnvironment = decodeRuntimeEnvironment(sf.bytes);
              else if (sf.field === 8 && sf.bytes) setup.clientVersion = textDecoder.decode(sf.bytes);
              else if (sf.field === 9 && sf.bytes) setup.languageServerVersion = textDecoder.decode(sf.bytes);
              else if (sf.field === 10 && sf.varint !== undefined) setup.backend = toSignedInt32(sf.varint);
              else if (sf.field === 11 && sf.bytes) setup.variant = textDecoder.decode(sf.bytes);
              else if (sf.field === 12 && sf.varint !== undefined) setup.speakProgress = sf.varint !== 0n;
              else if (sf.field === 15 && sf.bytes) setup.callId = textDecoder.decode(sf.bytes);
              else if (sf.field === 16 && sf.varint !== undefined) setup.hostedOnProxy = sf.varint !== 0n;
              else if (sf.field === 20 && sf.bytes) setup.agentName = textDecoder.decode(sf.bytes);
              else if (sf.field === 21 && sf.bytes) setup.personaInstructions = textDecoder.decode(sf.bytes);
            }
            out.setup = setup;
          }
          break;
        case 2:
          if (cf.bytes) out.micAudio = cf.bytes;
          break;
        case 4:
          if (cf.bytes) {
            const reply: NonNullable<DecodedStreamVoiceRequest["languageServerReply"]> = {};
            for (const lf of decodeFields(cf.bytes)) {
              if (lf.field === 1 && lf.varint !== undefined) reply.callId = toSignedInt64(lf.varint);
              else if (lf.field === 2 && lf.bytes) reply.response = lf.bytes;
              else if (lf.field === 3 && lf.bytes) {
                reply.hasEnd = true;
                for (const stf of decodeFields(lf.bytes)) {
                  if (stf.field === 1 && stf.varint !== undefined) reply.statusCode = toSignedInt32(stf.varint);
                  else if (stf.field === 2 && stf.bytes) reply.statusMessage = textDecoder.decode(stf.bytes);
                }
              }
            }
            out.languageServerReply = reply;
          }
          break;
        case 5:
          if (cf.bytes) {
            const ut: NonNullable<DecodedStreamVoiceRequest["userTranscript"]> = {};
            for (const uf of decodeFields(cf.bytes)) {
              if (uf.field === 1 && uf.bytes) ut.text = textDecoder.decode(uf.bytes);
              else if (uf.field === 2 && uf.varint !== undefined) ut.isFinal = uf.varint !== 0n;
            }
            out.userTranscript = ut;
          }
          break;
        case 7:
          if (cf.varint !== undefined) out.micSeq = toSignedInt64(cf.varint);
          break;
      }
    }
  }
  return out;
}

export interface DecodedStreamVoiceResponse {
  voiceAudio?: Uint8Array;
  status?: {
    state: number;
    failureReason: number;
    message?: string;
    attempt?: number;
    maxAttempts?: number;
    cascadeId?: string;
  };
  languageServerCall?: {
    callId: bigint;
    method?: number;
    isCancel?: boolean;
  };
  event?: {
    eventName: string;
    attributes?: Record<string, string>;
  };
  voiceTranscript?: {
    text: string;
    seq?: number;
    audioMs?: number;
  };
  userSpeech?: {
    text: string;
    seq?: number;
    interim?: boolean;
  };
  clearAudio?: boolean;
  audioTiming?: {
    seq?: number;
    audioMs?: number;
    playbackSpeed?: number;
  };
  ackMicSeq?: bigint;
  /** Non-secret frame kind labels seen in this `VoiceServerMessage`. */
  frameTypes: string[];
}

/** Decodes `StreamVoiceResponse { message: VoiceServerMessage }` protobuf bytes. */
export function decodeStreamVoiceResponse(buf: Uint8Array): DecodedStreamVoiceResponse {
  const frameTypes: string[] = [];
  const out: DecodedStreamVoiceResponse = { frameTypes };
  for (const rf of decodeFields(buf)) {
    if (rf.field !== 1 || !rf.bytes) {
      frameTypes.push(`resp_field_${rf.field}`);
      continue;
    }
    for (const sf of decodeFields(rf.bytes)) {
      switch (sf.field) {
        case 1:
          if (sf.bytes && sf.bytes.byteLength > 0) {
            if (out.voiceAudio) {
              const merged = new Uint8Array(out.voiceAudio.byteLength + sf.bytes.byteLength);
              merged.set(out.voiceAudio, 0);
              merged.set(sf.bytes, out.voiceAudio.byteLength);
              out.voiceAudio = merged;
            } else {
              out.voiceAudio = sf.bytes;
            }
            frameTypes.push("voice_audio");
          }
          break;
        case 2:
          if (sf.bytes) {
            const st: NonNullable<DecodedStreamVoiceResponse["status"]> = { state: 0, failureReason: 0 };
            for (const f of decodeFields(sf.bytes)) {
              if (f.field === 1 && f.varint !== undefined) st.state = toSignedInt32(f.varint);
              else if (f.field === 2 && f.varint !== undefined) st.failureReason = toSignedInt32(f.varint);
              else if (f.field === 3 && f.bytes) st.message = textDecoder.decode(f.bytes);
              else if (f.field === 4 && f.varint !== undefined) st.attempt = toSignedInt32(f.varint);
              else if (f.field === 5 && f.varint !== undefined) st.maxAttempts = toSignedInt32(f.varint);
              else if (f.field === 6 && f.bytes) st.cascadeId = textDecoder.decode(f.bytes);
            }
            out.status = st;
            const stateName = STREAM_VOICE_STATE_NAME[st.state] ?? `STATE_${st.state}`;
            const reasonSuffix =
              st.failureReason !== 0
                ? `:${STREAM_VOICE_FAILURE_REASON_NAME[st.failureReason] ?? `REASON_${st.failureReason}`}`
                : "";
            frameTypes.push(`status:${stateName}${reasonSuffix}`);
          }
          break;
        case 3:
          if (sf.bytes) {
            let callId = 0n;
            let method: number | undefined;
            let isCancel = false;
            for (const f of decodeFields(sf.bytes)) {
              if (f.field === 1 && f.varint !== undefined) callId = f.varint;
              else if (f.field === 2 && f.bytes) {
                for (const startF of decodeFields(f.bytes)) {
                  if (startF.field === 1 && startF.varint !== undefined) method = toSignedInt32(startF.varint);
                }
              } else if (f.field === 3) {
                isCancel = true;
              }
            }
            out.languageServerCall = { callId, ...(method !== undefined ? { method } : {}), ...(isCancel ? { isCancel } : {}) };
            if (isCancel) {
              frameTypes.push("ls_cancel");
            } else {
              const methodName =
                method !== undefined ? (STREAM_VOICE_LS_METHOD_NAME[method] ?? `METHOD_${method}`) : "METHOD_UNSPECIFIED";
              frameTypes.push(`ls_call:${methodName}`);
            }
          }
          break;
        case 4:
          if (sf.bytes) {
            let eventName = "";
            let attributes: Record<string, string> | undefined;
            for (const ef of decodeFields(sf.bytes)) {
              if (ef.field === 1 && ef.bytes) {
                eventName = textDecoder.decode(ef.bytes);
              } else if (ef.field === 2 && ef.bytes) {
                let k = "";
                let v = "";
                for (const af of decodeFields(ef.bytes)) {
                  if (af.field === 1 && af.bytes) k = textDecoder.decode(af.bytes);
                  else if (af.field === 2 && af.bytes) v = textDecoder.decode(af.bytes);
                }
                if (k) {
                  attributes ??= {};
                  attributes[k] = v;
                }
              }
            }
            out.event = { eventName, ...(attributes ? { attributes } : {}) };
            const safeName = eventName.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 48);
            frameTypes.push(safeName ? `event:${safeName}` : "event");
          } else {
            frameTypes.push("event");
          }
          break;
        case 5:
          frameTypes.push("voice_chat");
          break;
        case 6:
          frameTypes.push("snapshot");
          break;
        case 7:
          if (sf.bytes) {
            const vt: NonNullable<DecodedStreamVoiceResponse["voiceTranscript"]> = { text: "" };
            for (const f of decodeFields(sf.bytes)) {
              if (f.field === 1 && f.bytes) vt.text = textDecoder.decode(f.bytes);
              else if (f.field === 2 && f.varint !== undefined) vt.seq = toSignedInt32(f.varint);
              else if (f.field === 3 && f.varint !== undefined) vt.audioMs = toSignedInt32(f.varint);
            }
            out.voiceTranscript = vt;
            frameTypes.push("voice_transcript");
          }
          break;
        case 8:
          if (sf.bytes) {
            const us: NonNullable<DecodedStreamVoiceResponse["userSpeech"]> = { text: "" };
            for (const f of decodeFields(sf.bytes)) {
              if (f.field === 1 && f.bytes) us.text = textDecoder.decode(f.bytes);
              else if (f.field === 2 && f.varint !== undefined) us.seq = toSignedInt32(f.varint);
              else if (f.field === 3 && f.varint !== undefined) us.interim = f.varint !== 0n;
            }
            out.userSpeech = us;
            frameTypes.push("user_speech");
          }
          break;
        case 9:
          out.clearAudio = true;
          frameTypes.push("clear_audio");
          break;
        case 10:
          if (sf.bytes) {
            const at: NonNullable<DecodedStreamVoiceResponse["audioTiming"]> = {};
            for (const f of decodeFields(sf.bytes)) {
              if (f.field === 1 && f.varint !== undefined) at.seq = toSignedInt32(f.varint);
              else if (f.field === 2 && f.varint !== undefined) at.audioMs = toSignedInt32(f.varint);
              else if (f.field === 3 && f.fixed64) at.playbackSpeed = readFloat64(f.fixed64);
            }
            out.audioTiming = at;
            frameTypes.push("audio_timing");
          }
          break;
        case 11:
          frameTypes.push("ask_question_progress");
          break;
        case 12:
          if (sf.varint !== undefined) {
            out.ackMicSeq = sf.varint;
            frameTypes.push("ack_mic_seq");
          }
          break;
        default:
          frameTypes.push(`field_${sf.field}`);
          break;
      }
    }
  }
  return out;
}

/** Encodes a `StreamVoiceResponse` protobuf payload (for round-trip tests and mock gRPC servers). */
export function encodeStreamVoiceResponse(msg: {
  voiceAudio?: Uint8Array;
  status?: { state: number; failureReason?: number; message?: string; attempt?: number; maxAttempts?: number; cascadeId?: string };
  languageServerCall?: { callId: number | bigint; method?: number; isCancel?: boolean };
  event?: { eventName: string; attributes?: Record<string, string> };
  voiceTranscript?: { text: string; seq?: number; audioMs?: number };
  userSpeech?: { text: string; seq?: number; interim?: boolean };
  clearAudio?: boolean;
  audioTiming?: { seq?: number; audioMs?: number; playbackSpeed?: number };
  ackMicSeq?: number | bigint;
}): Uint8Array {
  const sw = new ProtoWriter();
  if (msg.voiceAudio && msg.voiceAudio.byteLength > 0) sw.writeBytes(1, msg.voiceAudio);
  if (msg.status) {
    const st = new ProtoWriter();
    if (msg.status.state !== 0) st.writeVarint(1, msg.status.state);
    if (msg.status.failureReason) st.writeVarint(2, msg.status.failureReason);
    if (msg.status.message) st.writeString(3, msg.status.message);
    if (msg.status.attempt) st.writeVarint(4, msg.status.attempt);
    if (msg.status.maxAttempts) st.writeVarint(5, msg.status.maxAttempts);
    if (msg.status.cascadeId) st.writeString(6, msg.status.cascadeId);
    sw.writeMessage(2, st.finish());
  }
  if (msg.languageServerCall) {
    const lc = new ProtoWriter();
    lc.writeVarint(1, msg.languageServerCall.callId);
    if (msg.languageServerCall.isCancel) {
      lc.writeMessage(3, new Uint8Array(0));
    } else {
      const startW = new ProtoWriter();
      if (msg.languageServerCall.method) startW.writeVarint(1, msg.languageServerCall.method);
      lc.writeMessage(2, startW.finish());
    }
    sw.writeMessage(3, lc.finish());
  }
  if (msg.event) {
    const ev = new ProtoWriter();
    if (msg.event.eventName) ev.writeString(1, msg.event.eventName);
    if (msg.event.attributes) {
      for (const [k, v] of Object.entries(msg.event.attributes)) {
        const entry = new ProtoWriter();
        if (k) entry.writeString(1, k);
        if (v) entry.writeString(2, v);
        ev.writeMessage(2, entry.finish());
      }
    }
    sw.writeMessage(4, ev.finish());
  }
  if (msg.voiceTranscript) {
    const vt = new ProtoWriter();
    if (msg.voiceTranscript.text) vt.writeString(1, msg.voiceTranscript.text);
    if (msg.voiceTranscript.seq) vt.writeVarint(2, msg.voiceTranscript.seq);
    if (msg.voiceTranscript.audioMs) vt.writeVarint(3, msg.voiceTranscript.audioMs);
    sw.writeMessage(7, vt.finish());
  }
  if (msg.userSpeech) {
    const us = new ProtoWriter();
    if (msg.userSpeech.text) us.writeString(1, msg.userSpeech.text);
    if (msg.userSpeech.seq) us.writeVarint(2, msg.userSpeech.seq);
    if (msg.userSpeech.interim) us.writeBool(3, true);
    sw.writeMessage(8, us.finish());
  }
  if (msg.clearAudio) sw.writeMessage(9, new Uint8Array(0));
  if (msg.audioTiming) {
    const at = new ProtoWriter();
    if (msg.audioTiming.seq) at.writeVarint(1, msg.audioTiming.seq);
    if (msg.audioTiming.audioMs) at.writeVarint(2, msg.audioTiming.audioMs);
    if (msg.audioTiming.playbackSpeed) at.writeDouble(3, msg.audioTiming.playbackSpeed);
    sw.writeMessage(10, at.finish());
  }
  if (msg.ackMicSeq !== undefined) sw.writeVarint(12, msg.ackMicSeq);

  const rw = new ProtoWriter();
  rw.writeMessage(1, sw.finish());
  return rw.finish();
}

// --- google.rpc.Status (`grpc-status-details-bin`) ---------------------------

export interface DecodedGrpcStatusDetails {
  code?: number;
  message?: string;
  errorReasons: string[];
}

/**
 * Decodes a base64 `grpc-status-details-bin` header (`google.rpc.Status`) and extracts
 * any `google.rpc.ErrorInfo.reason` strings (e.g. `LOCATION_NOT_ELIGIBLE`,
 * `ACCESS_TOKEN_SCOPE_INSUFFICIENT`). Never throws on malformed input.
 */
export function decodeGrpcStatusDetails(rawBase64: string): DecodedGrpcStatusDetails {
  const trimmed = rawBase64.trim();
  if (!trimmed) return { errorReasons: [] };
  try {
    const bytes = base64ToBytes(trimmed);
    if (bytes.byteLength === 0) return { errorReasons: [] };
    let code: number | undefined;
    let message: string | undefined;
    const errorReasons: string[] = [];
    for (const f of decodeFields(bytes)) {
      if (f.field === 1 && f.varint !== undefined) {
        code = toSignedInt32(f.varint);
      } else if (f.field === 2 && f.bytes) {
        message = textDecoder.decode(f.bytes);
      } else if (f.field === 3 && f.bytes) {
        let typeUrl = "";
        let value: Uint8Array | undefined;
        for (const af of decodeFields(f.bytes)) {
          if (af.field === 1 && af.bytes) typeUrl = textDecoder.decode(af.bytes);
          else if (af.field === 2 && af.bytes) value = af.bytes;
        }
        if (value && (typeUrl.endsWith("/google.rpc.ErrorInfo") || typeUrl === "google.rpc.ErrorInfo")) {
          for (const ef of decodeFields(value)) {
            if (ef.field === 1 && ef.bytes) {
              const reason = textDecoder.decode(ef.bytes).trim();
              if (reason) errorReasons.push(reason);
            }
          }
        }
      }
    }
    return {
      ...(code !== undefined ? { code } : {}),
      ...(message !== undefined ? { message } : {}),
      errorReasons,
    };
  } catch {
    return { errorReasons: [] };
  }
}
