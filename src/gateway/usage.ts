import "../identities/model-price-source.ts";
import { estimateBedrockTokenCost, estimateChatModelTokenCost, estimateDetailedModelTokenCost, isUnknownZaiClaudeModel, routeUpstreamModel } from "../identities/model-pricing.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  decompressConnectPayload,
  extractCursorJsonUsage,
  extractCursorProtoUsage,
  isConnectEnvelopedContentType,
  type CursorExtractedUsage,
} from "./connect-rpc.ts";
import type { UsageStyle } from "./providers/index.ts";
import type { GatewayProvider } from "./types.ts";
import { redactText, summariseErrorJson, type UpstreamErrorSummary } from "./upstream-error.ts";
import { MAX_SHAPE_EVENTS, usageLogEvent, usageShape, type UsageShape } from "./usage-shape.ts";

/**
 * Token counts for one upstream response.
 *
 * Semantics (identical for every style): `inputTokens` is UNCACHED input only,
 * and cache reads and writes are reported separately. Anthropic already reports
 * it that way. OpenAI reports prompt tokens INCLUDING cached tokens, so the tap
 * subtracts `cached_tokens` from them. Total input is therefore
 * `inputTokens + cacheReadTokens + cacheWriteTokens`, and summing the fields
 * never double counts, for the daily cap or for cost.
 */
export interface UsageCounts {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  /** Reasoning tokens already included in outputTokens when the chat API reports them. */
  reasoningTokens?: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export function hasUsageTokens(counts: UsageCounts): boolean {
  return counts.inputTokens + counts.outputTokens + counts.cacheReadTokens + counts.cacheWriteTokens > 0;
}

/** Most distinct tool names kept for one response, and the longest kept name. Names are labels only: no tool input or result is read. */
export const MAX_TOOL_NAMES = 32;
export const MAX_TOOL_NAME_CHARS = 64;
/** Longest kept stop reason. It is a provider enum (`end_turn`, `tool_use`, `stop`, `completed`), never model text. */
export const MAX_STOP_REASON_CHARS = 64;
/** Most distinct tool calls remembered for de-duplication. Past it the count still grows but repeats may be counted twice. */
const MAX_TOOL_KEYS = 4096;

/**
 * Metadata of one upstream response, without any content: why the model stopped and which tools it called.
 * `toolCalls` counts every call; `toolNames` holds the distinct names, at most MAX_TOOL_NAMES of MAX_TOOL_NAME_CHARS each.
 */
export interface ResponseMeta {
  stopReason?: string;
  toolCalls: number;
  toolNames: string[];
}

/** A short label from provider data: control characters removed, cut to `max` characters. Undefined when nothing is left. */
export function cleanLabel(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  let s = v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (s.length > max) {
    s = s.slice(0, max);
    // Do not end on half of a surrogate pair.
    const last = s.charCodeAt(s.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1);
  }
  return s === "" ? undefined : s;
}

/** Largest JSON body held for parsing; beyond it the result is zero counts. */
const MAX_JSON_BYTES = 4 * 1024 * 1024;
/** Largest single SSE event held; a bigger event is skipped. */
const MAX_EVENT_BYTES = 1024 * 1024;

/**
 * Outcome of the tap: "ok" usage found, "none" a well-formed body without usage,
 * "unparseable" nothing usable and some of it was not valid, "overflow" part of
 * the body exceeded a cap so counts may be incomplete.
 */
export type UsageStatus = "ok" | "none" | "unparseable" | "overflow";

type Obj = Record<string, unknown>;
type ChatUsage = Obj;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const anthropicUsage = (root: Obj, msg: Obj): Obj | undefined => isObj(msg.usage) ? msg.usage : isObj(root.usage) ? root.usage : undefined;
const hasChatPromptCount = (usage: unknown): usage is ChatUsage => isObj(usage) && num(usage.prompt_tokens) !== undefined;
/** A Chat Completions usage object may name its counters like Chat Completions or like Responses (SubQ answers both on one route). */
const CHAT_COUNT_KEYS = ["prompt_tokens", "completion_tokens", "input_tokens", "output_tokens", "total_tokens"] as const;
const hasChatCount = (usage: unknown): usage is ChatUsage => isObj(usage) && CHAT_COUNT_KEYS.some((k) => num(usage[k]) !== undefined);

/** Use the top-level count first. A placeholder usage object does not hide a count in a choice. */
function chatUsage(root: Obj): ChatUsage | undefined {
  if (hasChatPromptCount(root.usage)) return root.usage;
  const choices = Array.isArray(root.choices) ? root.choices : [];
  for (const choice of choices) {
    if (isObj(choice) && hasChatPromptCount(choice.usage)) return choice.usage;
  }
  // No prompt count anywhere: a usage object that carries only the output (or total) count still holds data.
  if (hasChatCount(root.usage)) return root.usage;
  for (const choice of choices) {
    if (isObj(choice) && hasChatCount(choice.usage)) return choice.usage;
  }
  return undefined;
}

/**
 * An error the provider reported inside a response that began with HTTP 200 (the status is already sent, so the
 * stream carries the failure instead). `event` is the event's own type (`error`, `response.failed`), else its SSE
 * event name, else `error`. Fields come from the provider's error object only, cut short and redacted; no prompt
 * or output text is ever held.
 */
export interface StreamErrorEvent extends UpstreamErrorSummary {
  event: string;
  requestId?: string;
}

const EVENT_NAME_MAX = 40;
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
}

/**
 * Observes response bytes and extracts token usage. It never alters or delays
 * the bytes (callers pass the same chunk on), never throws, and holds at most
 * one partial SSE event or a capped JSON body. When it observes the shape, it also holds the last SSE data frame.
 */
/** Largest AWS event-stream frame the tap buffers (real frames are a few KiB). A larger length prefix ends the observation. */
const MAX_FRAME_BYTES = 1024 * 1024;
const SSE_FIELDS = ["event:", "data:", "id:", "retry:"];

export class UsageTap {
  private readonly counts: UsageCounts = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  // SSE or JSON. When the upstream names neither (the Codex backend sends no content-type on its
  // SSE), the mode is decided from the first non-whitespace byte: `e`(vent), `d`(ata) or `:` is SSE.
  private sse: boolean;
  private sniffing: boolean;
  private held0: Uint8Array = new Uint8Array(0);
  private readonly decoder = new TextDecoder("utf-8");
  // JSON mode
  private readonly parts: Uint8Array[] = [];
  private held = 0;
  private overflow = false;
  private found = false;
  private bad = false;
  // SSE mode
  private line = "";
  private lineTooLong = false;
  private skipLf = false;
  private data: string[] = [];
  private dataBytes = 0;
  private eventTooBig = false;
  private eventName = "";
  private streamErr: StreamErrorEvent | undefined;
  private readonly eventNames: string[] = [];
  private eventsTruncated = false;
  private lastData: string | undefined;
  private lastDataHasUsage = false;
  private chatUsageKeys: string[] | undefined;
  private jsonShape: UsageShape | undefined;
  // Response metadata (never content)
  private stopReason: string | undefined;
  private toolCalls = 0;
  private readonly toolNames: string[] = [];
  private readonly toolKeys = new Set<string>();

  // Bedrock native streams are AWS binary event frames, not SSE: ConverseStream frames carry plain JSON, and InvokeModelWithResponseStream
  // frames carry `{"bytes":"<base64>"}` that wraps one Anthropic Messages stream event. Frames are read one by one as they complete.
  private readonly framed: boolean;
  /** ConnectRPC 5-byte enveloped streams (Grok Build: `application/connect+proto`, `application/connect+json`, `application/grpc*`). */
  private readonly connectEnveloped: boolean;
  private readonly connectJson: boolean;
  /** Unary protobuf ConnectRPC responses (Grok Build: `application/proto`, `application/x-protobuf`). */
  private readonly connectProtoUnary: boolean;
  private cursorDeltaOutputTokens = 0;
  private frameBuf: Buffer = Buffer.alloc(0);
  private frameDead = false;

  constructor(private readonly style: UsageStyle, contentType: string, private readonly observeShape?: "miss" | "shape") {
    const ct = contentType.toLowerCase();
    this.framed = style === "bedrock" && ct.includes("eventstream");
    this.connectEnveloped = style === "cursor" && isConnectEnvelopedContentType(ct);
    this.connectJson = this.connectEnveloped && ct.includes("+json");
    this.connectProtoUnary = style === "cursor" && !this.connectEnveloped && !ct.includes("json") && !ct.includes("text/event-stream");
    this.sse = !this.connectEnveloped && !this.connectProtoUnary && ct.includes("text/event-stream");
    this.sniffing = !this.framed && !this.connectEnveloped && !this.connectProtoUnary && !this.sse && !ct.includes("json");
  }

  write(chunk: Uint8Array): void {
    try {
      if (this.connectEnveloped) {
        this.writeConnectFrames(chunk);
        return;
      }
      if (this.connectProtoUnary) {
        this.writeJson(chunk);
        return;
      }
      if (this.framed) {
        this.writeFrames(chunk);
        return;
      }
      if (this.sniffing) {
        const rest = this.sniff(chunk);
        if (rest === undefined) return; // Still undecided: the prefix is held.
        chunk = rest;
      }
      if (this.sse) this.writeSse(chunk);
      else this.writeJson(chunk);
    } catch {
      // Observation must never affect the response.
    }
  }

  /** The first error the response carried inside its body (HTTP 200 with an `error` or `response.failed` event, a Chat Completions error chunk, an Anthropic `event: error`). */
  streamError(): StreamErrorEvent | undefined {
    this.result();
    return this.streamErr;
  }

  /** Why the model stopped and which tools it called. Call after the body ends (it flushes pending input, like result()). */
  meta(): ResponseMeta {
    this.result();
    return { ...(this.stopReason ? { stopReason: this.stopReason } : {}), toolCalls: this.toolCalls, toolNames: [...this.toolNames] };
  }

  /** True when the body is being read as SSE (named by the upstream or sniffed). */
  isSse(): boolean {
    return this.sse;
  }

  /** Call after status(). For Anthropic streams, prefer a frame with usage to the final stop frame. */
  shape(): UsageShape {
    if (this.framed || this.connectEnveloped || this.connectProtoUnary) return { format: "other" };
    if (!this.sse) return this.jsonShape ?? { format: "json", data: this.overflow ? "overflow" : this.bad ? "unparseable" : "empty" };
    const events = this.eventNames;
    const lastData = this.lastData;
    this.lastData = undefined;
    try {
      if (lastData !== undefined) return usageShape(JSON.parse(lastData), "sse", events, this.eventsTruncated);
    } catch {
      return { format: "sse", events, data: "unparseable", ...(this.eventsTruncated ? { truncated: true } : {}) };
    }
    return { format: "sse", events, data: "empty", ...(this.eventsTruncated ? { truncated: true } : {}) };
  }

  /**
   * Decides SSE or JSON from the first non-whitespace bytes when the upstream named neither.
   * SSE starts with a field name followed by a colon (event, data, id, retry) or a `:` comment;
   * anything else is JSON. Returns the bytes to process once decided, undefined while the
   * prefix is still too short to tell (at most 6 bytes are held).
   */
  private sniff(chunk: Uint8Array): Uint8Array | undefined {
    let all = chunk;
    if (this.held0.length > 0) {
      all = new Uint8Array(this.held0.length + chunk.length);
      all.set(this.held0);
      all.set(chunk, this.held0.length);
      this.held0 = new Uint8Array(0);
    }
    const first = all.findIndex((b) => b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d);
    if (first === -1) return undefined; // Whitespace carries nothing in either mode.
    const body = all.subarray(first);
    const head = String.fromCharCode(...body.subarray(0, 6));
    const isField = SSE_FIELDS.some((f) => head.startsWith(f));
    const couldBe = head.startsWith(":") || isField || (head.length < 6 && SSE_FIELDS.some((f) => f.startsWith(head)));
    if (!isField && !head.startsWith(":") && couldBe) {
      this.held0 = body.slice();
      return undefined;
    }
    this.sniffing = false;
    this.sse = isField || head.startsWith(":");
    return body;
  }

  /** Call after the body ends (it flushes pending input, like result()). */
  status(): UsageStatus {
    this.result();
    if (this.overflow) return "overflow";
    if (this.found) return "ok";
    return this.bad ? "unparseable" : "none";
  }

  result(): UsageCounts {
    try {
      if (this.sse) {
        this.feedText(this.decoder.decode());
        this.endLine();
        this.dispatch();
      } else if (!this.overflow && this.held > 0 && this.parts.length > 0) {
        const buf = new Uint8Array(this.held);
        let at = 0;
        for (const p of this.parts) {
          buf.set(p, at);
          at += p.length;
        }
        this.parts.length = 0;
        if (this.connectProtoUnary) {
          const payload = decompressConnectPayload(buf, false);
          if (payload) this.applyCursorExtracted(extractCursorProtoUsage(payload));
          else this.bad = true;
        } else {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(buf));
          // A Gemini stream without `alt=sse` is a JSON array of chunks; usage is cumulative, so the last one wins.
          if (this.observeShape === "shape") this.jsonShape = usageShape(parsed, "json");
          else if (this.style === "gemini" && Array.isArray(parsed)) for (const chunk of parsed) this.apply(chunk);
          else this.apply(parsed);
          if (this.observeShape === "miss" && !hasUsageTokens(this.counts)) this.jsonShape = usageShape(parsed, "json");
        }
      }
    } catch {
      this.bad = true; // Malformed body: keep whatever was parsed so far.
    }
    return { ...this.counts };
  }

  /**
   * Reads ConnectRPC 5-byte enveloped frames (byte 0: flags bitmask, bytes 1..4: big-endian payload length).
   * Supports optional gzip decompression (`flags & 0x01`), Connect end-of-stream JSON frames (`flags & 0x02`),
   * enveloped JSON (`application/connect+json`), and protobuf wire-format payloads (`application/connect+proto`).
   */
  private writeConnectFrames(chunk: Uint8Array): void {
    if (this.frameDead) return;
    this.frameBuf = this.frameBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.frameBuf, chunk]);
    for (;;) {
      const buf = this.frameBuf;
      if (buf.length < 5) return;
      const flags = buf[0]!;
      const length = buf.readUInt32BE(1);
      if ((flags & ~0x03) !== 0 || length > MAX_FRAME_BYTES) {
        this.frameDead = true;
        if (length > MAX_FRAME_BYTES) this.overflow = true;
        else this.bad = true;
        this.frameBuf = Buffer.alloc(0);
        return;
      }
      if (buf.length < 5 + length) return;
      const rawPayload = buf.subarray(5, 5 + length);
      this.frameBuf = buf.subarray(5 + length);
      const payload = decompressConnectPayload(rawPayload, (flags & CONNECT_FLAG_COMPRESSED) !== 0);
      if (!payload) {
        this.bad = true;
        continue;
      }
      const isEndStream = (flags & CONNECT_FLAG_END_STREAM) !== 0;
      if (isEndStream || this.connectJson) {
        try {
          const parsed: unknown = JSON.parse(new TextDecoder().decode(payload));
          if (isObj(parsed)) {
            this.noteError(parsed, "");
            this.applyCursor(parsed);
          }
        } catch {
          this.bad = true;
        }
      } else {
        this.applyCursorExtracted(extractCursorProtoUsage(payload));
      }
    }
  }

  /**
   * Reads the complete AWS event-stream frames of a chunk (prelude: total length, headers length, prelude CRC; then headers, payload,
   * message CRC). Memory is bounded by one frame. A length prefix that cannot be a frame ends the observation: the usage then stays
   * what was read so far (status `unparseable` when nothing was).
   */
  private writeFrames(chunk: Uint8Array): void {
    if (this.frameDead) return;
    this.frameBuf = this.frameBuf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.frameBuf, chunk]);
    for (;;) {
      const buf = this.frameBuf;
      if (buf.length < 12) return;
      const total = buf.readUInt32BE(0);
      const headers = buf.readUInt32BE(4);
      if (total < 16 || total > MAX_FRAME_BYTES || headers > total - 16) {
        this.frameDead = true;
        this.bad = true;
        this.frameBuf = Buffer.alloc(0);
        return;
      }
      if (buf.length < total) return;
      this.framePayload(buf.subarray(12 + headers, total - 4).toString("utf8"));
      this.frameBuf = buf.subarray(total);
    }
  }

  /** One frame payload: a Converse event (plain JSON) or an `InvokeModelWithResponseStream` chunk whose base64 `bytes` hold an Anthropic stream event. */
  private framePayload(payload: string): void {
    let root: unknown;
    try {
      root = JSON.parse(payload);
    } catch {
      this.bad = true;
      return;
    }
    if (!isObj(root)) return;
    if (typeof root.bytes === "string") {
      let inner: unknown;
      try {
        inner = JSON.parse(Buffer.from(root.bytes, "base64").toString("utf8"));
      } catch {
        this.bad = true;
        return;
      }
      if (!isObj(inner)) return;
      this.noteError(inner, "");
      // The model of the request is the Bedrock model id of the path (priced by id); the short name inside the event must not replace it.
      const model = this.counts.model;
      this.applyAnthropic(inner);
      if (model === undefined) delete this.counts.model;
      else this.counts.model = model;
      return;
    }
    this.noteStop(root.stopReason);
    if (isObj(root.start) && isObj(root.start.toolUse)) this.noteTool(root.start.toolUse.name, `b:${text(root.start.toolUse.toolUseId) ?? this.toolCalls}`);
    if (isObj(root.usage)) this.applyBedrock(root);
  }

  private writeJson(chunk: Uint8Array): void {
    if (this.overflow) return;
    if (this.held + chunk.length > MAX_JSON_BYTES) {
      this.overflow = true;
      this.parts.length = 0;
      this.held = 0;
      return;
    }
    this.parts.push(chunk.slice());
    this.held += chunk.length;
  }

  private writeSse(chunk: Uint8Array): void {
    this.feedText(this.decoder.decode(chunk, { stream: true }));
  }

  private feedText(text: string): void {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      if (this.skipLf) {
        this.skipLf = false;
        if (ch === 10) {
          start = i + 1;
          continue;
        }
      }
      if (ch !== 10 && ch !== 13) continue;
      this.appendLine(text.slice(start, i));
      this.endLine();
      if (ch === 13) this.skipLf = true;
      start = i + 1;
    }
    this.appendLine(text.slice(start));
  }

  private appendLine(s: string): void {
    if (!s || this.lineTooLong) return;
    if (this.line.length + s.length > MAX_EVENT_BYTES) {
      this.lineTooLong = true;
      this.line = "";
      return;
    }
    this.line += s;
  }

  private endLine(): void {
    const line = this.line;
    const tooLong = this.lineTooLong;
    this.line = "";
    this.lineTooLong = false;
    if (tooLong) {
      this.eventTooBig = true;
      this.overflow = true;
      return;
    }
    if (line === "") {
      this.dispatch();
      return;
    }
    if (line.startsWith("event:")) {
      this.eventName = line.slice(6).trim().slice(0, EVENT_NAME_MAX);
      return;
    }
    if (!line.startsWith("data:")) return; // comments, id:, retry:
    let v = line.slice(5);
    if (v.startsWith(" ")) v = v.slice(1);
    this.dataBytes += v.length + 1; // count the newline so empty lines are bounded too
    if (this.dataBytes > MAX_EVENT_BYTES) {
      this.eventTooBig = true;
      this.overflow = true;
      this.data = [];
      return;
    }
    if (!this.eventTooBig) this.data.push(v);
  }

  private dispatch(): void {
    const data = this.data;
    const skip = this.eventTooBig;
    const eventName = this.eventName;
    this.eventName = "";
    this.data = [];
    this.dataBytes = 0;
    this.eventTooBig = false;
    if (skip || data.length === 0) return;
    const joined = data.join("\n");
    if (joined === "[DONE]") return;
    let parsed: unknown;
    if (this.observeShape !== "shape") {
      try {
        parsed = JSON.parse(joined);
        this.apply(parsed, eventName);
      } catch {
        this.bad = true; // Not JSON: ignore the event.
      }
    }
    if (this.observeShape && !hasUsageTokens(this.counts)) {
      if (this.eventNames.length === MAX_SHAPE_EVENTS) {
        this.eventNames.splice(MAX_SHAPE_EVENTS / 2, 1);
        this.eventsTruncated = true;
      }
      this.eventNames.push(usageLogEvent(eventName));
      const usage = this.style === "anthropic" && isObj(parsed) ? anthropicUsage(parsed, isObj(parsed.message) ? parsed.message : parsed) : undefined;
      if (usage && Object.keys(usage).length > 0) {
        this.lastDataHasUsage = true;
        this.lastData = joined;
      } else if (!this.lastDataHasUsage) {
        this.lastData = joined;
      }
    } else {
      this.lastData = undefined;
      this.lastDataHasUsage = false;
    }
  }

  private apply(root: unknown, eventName = ""): void {
    if (!isObj(root)) {
      this.bad = true;
      return;
    }
    this.noteError(root, eventName);
    if (this.style === "anthropic") this.applyAnthropic(root);
    else if (this.style === "openai-responses") this.applyResponses(root);
    else if (this.style === "gemini") this.applyGemini(root);
    else if (this.style === "bedrock") this.applyBedrock(root);
    else if (this.style === "cursor") this.applyCursor(root);
    else this.applyChat(root);
  }

  /** Cursor / Grok Build ConnectRPC JSON responses may carry `tokenUsage`, `usage`, or `tokenDelta` (top-level or nested). */
  private applyCursor(root: Obj): void {
    this.applyCursorExtracted(extractCursorJsonUsage(root));
  }

  private applyCursorExtracted(u: CursorExtractedUsage | undefined): void {
    if (!u) return;
    const c = this.counts;
    if (u.model) this.setModel(u.model);
    let sawToken = false;
    if (u.inputTokens !== undefined) {
      c.inputTokens = Math.max(c.inputTokens, u.inputTokens);
      sawToken = true;
    }
    if (u.outputTokens !== undefined) {
      c.outputTokens = Math.max(c.outputTokens, u.outputTokens);
      sawToken = true;
    }
    if (u.outputTokensDelta !== undefined && u.outputTokensDelta > 0) {
      this.cursorDeltaOutputTokens += u.outputTokensDelta;
      c.outputTokens = Math.max(c.outputTokens, this.cursorDeltaOutputTokens);
      sawToken = true;
    }
    if (u.cacheReadTokens !== undefined) {
      c.cacheReadTokens = Math.max(c.cacheReadTokens, u.cacheReadTokens);
      sawToken = true;
    }
    if (u.cacheWriteTokens !== undefined) {
      c.cacheWriteTokens = Math.max(c.cacheWriteTokens, u.cacheWriteTokens);
      sawToken = true;
    }
    if (sawToken) this.found = true;
  }

  /**
   * Bedrock native runtime. Converse answers `{ usage: { inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens }, stopReason }`
   * (inputTokens excludes the cached tokens). InvokeModel of an Anthropic model answers the Anthropic Messages body, and an OpenAI-shaped
   * body is read as Chat Completions. Tool use is read as the block name only.
   */
  private applyBedrock(root: Obj): void {
    const u = root.usage;
    if (isObj(u) && num(u.inputTokens) === undefined && num(u.outputTokens) === undefined) {
      if (num(u.prompt_tokens) !== undefined) return this.applyChat(root);
      return this.applyAnthropic(root);
    }
    if (!isObj(u)) return root.type === undefined && Array.isArray(root.choices) ? this.applyChat(root) : this.applyAnthropic(root);
    this.noteStop(root.stopReason);
    const message = isObj(root.output) && isObj(root.output.message) ? root.output.message : undefined;
    if (Array.isArray(message?.content)) for (const b of message.content) if (isObj(b) && isObj(b.toolUse)) this.noteTool(b.toolUse.name, `b:${text(b.toolUse.toolUseId) ?? this.toolCalls}`);
    const c = this.counts;
    this.found = true;
    c.inputTokens = num(u.inputTokens) ?? 0;
    c.outputTokens = num(u.outputTokens) ?? 0;
    c.cacheReadTokens = num(u.cacheReadInputTokens) ?? 0;
    c.cacheWriteTokens = num(u.cacheWriteInputTokens) ?? 0;
  }

  /**
   * Remembers the first error event, whatever the API style: Responses `{type:"error",code,message}` and
   * `{type:"response.failed",response:{error}}`, Anthropic `event: error` with `{type:"error",error:{type,message}}`,
   * and Chat Completions `{error:{message,type,code}}` (also a failed non-streamed Responses body). A null or empty
   * `error` field is not an error.
   */
  private noteError(root: Obj, eventName: string): void {
    if (this.streamErr) return;
    const type = text(root.type);
    let source: Obj | undefined;
    let event: string;
    if (type === "error" || eventName === "error") {
      source = root;
      event = type ?? "error";
    } else if (type === "response.failed") {
      const r = isObj(root.response) ? root.response : undefined;
      source = r && (isObj(r.error) || text(r.error)) ? { error: r.error } : {};
      event = type;
    } else if (type === undefined && (isObj(root.error) || text(root.error) !== undefined) && !(isObj(root.error) && Object.keys(root.error).length === 0)) {
      source = root;
      event = eventName || (root.object === "response" ? "response.failed" : "error");
    } else return;
    const found: StreamErrorEvent = { event: redactText(event, EVENT_NAME_MAX), ...(summariseErrorJson(source) ?? {}) };
    const rid = text(root.request_id) ?? (isObj(root.response) ? text(root.response.id) : undefined) ?? text(root.id);
    if (rid) found.requestId = redactText(rid, 80);
    this.streamErr = found;
  }

  private setModel(v: unknown): void {
    if (typeof v === "string" && v) this.counts.model = v;
  }

  private applyAnthropic(root: Obj): void {
    const msg = isObj(root.message) ? root.message : root;
    this.setModel(msg.model);
    this.noteAnthropicMeta(root, msg);
    const u = anthropicUsage(root, msg);
    if (!u) return;
    const input = num(u.input_tokens);
    const output = num(u.output_tokens);
    const cacheRead = num(u.cache_read_input_tokens);
    const cacheWrite = num(u.cache_creation_input_tokens);
    if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return;
    // Values are cumulative, so keep the max: a compat provider sending
    // input_tokens:0 in message_delta must not zero the earlier input count.
    const c = this.counts;
    this.found = true;
    c.inputTokens = Math.max(c.inputTokens, input ?? 0);
    c.outputTokens = Math.max(c.outputTokens, output ?? 0);
    c.cacheReadTokens = Math.max(c.cacheReadTokens, cacheRead ?? 0);
    c.cacheWriteTokens = Math.max(c.cacheWriteTokens, cacheWrite ?? 0);
  }

  private applyResponses(root: Obj): void {
    const r = isObj(root.response) ? root.response : root;
    this.setModel(r.model);
    this.noteResponsesMeta(root, r);
    const u = r.usage;
    if (!isObj(u)) return;
    const prompt = num(u.input_tokens);
    if (prompt === undefined) return;
    this.setOpenAi(prompt, num(u.output_tokens), isObj(u.input_tokens_details) ? num(u.input_tokens_details.cached_tokens) : undefined);
  }

  /**
   * Gemini (a Code Assist answer, `{ response, traceId }`, or a public one with no envelope): `usageMetadata` is cumulative, so the latest event wins.
   * `promptTokenCount` includes the cached tokens (as OpenAI's does); thinking tokens are billed as output, so they join the output.
   * Tool-use prompt tokens are not read. `modelVersion` names the model; `finishReason` and `functionCall` parts give the metadata.
   */
  private applyGemini(top: Obj): void {
    // The Code Assist answer is `{ response, traceId }` (a pass-through keeps it); the public API answer has no envelope.
    const root = isObj(top.response) ? top.response : top;
    this.setModel(root.modelVersion);
    this.noteGeminiMeta(root);
    const u = root.usageMetadata;
    if (!isObj(u)) return;
    const prompt = num(u.promptTokenCount);
    if (prompt === undefined) return;
    this.setOpenAi(prompt, (num(u.candidatesTokenCount) ?? 0) + (num(u.thoughtsTokenCount) ?? 0), num(u.cachedContentTokenCount));
  }

  /** Gemini: `finishReason` of a candidate, and `functionCall` parts (name only; no arguments are read). */
  private noteGeminiMeta(root: Obj): void {
    if (!Array.isArray(root.candidates)) return;
    for (const candidate of root.candidates) {
      if (!isObj(candidate)) continue;
      this.noteStop(candidate.finishReason);
      const parts = isObj(candidate.content) && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
      for (const part of parts) if (isObj(part) && isObj(part.functionCall)) this.noteTool(part.functionCall.name);
    }
  }

  private applyChat(root: Obj): void {
    this.setModel(root.model);
    this.noteChatMeta(root);
    const u = chatUsage(root);
    if (!u) return;
    this.chatUsageKeys = Object.keys(u).filter((k) => /^[a-z_]{1,40}$/.test(k)).sort().slice(0, 12);
    const details = (v: unknown): Obj | undefined => (isObj(v) ? v : undefined);
    const promptRaw = num(u.prompt_tokens) ?? num(u.input_tokens);
    const total = num(u.total_tokens);
    // The output count: `completion_tokens` (Chat Completions), `output_tokens` (Responses names), else the total minus the prompt.
    const completion = num(u.completion_tokens) ?? num(u.output_tokens) ?? (total !== undefined && promptRaw !== undefined && total > promptRaw ? total - promptRaw : undefined);
    // Moonshot reports the cached prompt tokens as `cached_tokens` on the usage object itself.
    const cached = num(details(u.prompt_tokens_details)?.cached_tokens) ?? num(details(u.input_tokens_details)?.cached_tokens) ?? num(u.cached_tokens);
    if (promptRaw === undefined) {
      // A chunk with only the output count must not zero the prompt count of an earlier chunk.
      if (completion === undefined) return;
      this.found = true;
      this.counts.outputTokens = Math.max(this.counts.outputTokens, completion);
      return;
    }
    // Counts are cumulative: a later chunk that omits or zeroes the output count must not erase an earlier one.
    this.setOpenAi(Math.floor(promptRaw), Math.max(this.counts.outputTokens, completion ?? 0), cached);
    const reasoning = num(details(u.completion_tokens_details)?.reasoning_tokens) ?? num(details(u.output_tokens_details)?.reasoning_tokens);
    if (reasoning === undefined) delete this.counts.reasoningTokens;
    else this.counts.reasoningTokens = Math.min(reasoning, this.counts.outputTokens, Number.MAX_SAFE_INTEGER);
  }

  /** Names (never values) of the last Chat Completions usage object: the diagnostic for an answer that counted input but no output. */
  usageKeys(): string[] | undefined {
    return this.chatUsageKeys;
  }

  private noteStop(v: unknown): void {
    const s = cleanLabel(v, MAX_STOP_REASON_CHARS);
    if (s) this.stopReason = s;
  }

  /** Counts a tool call once per `key` (when given) and keeps its name, distinct and bounded. */
  private noteTool(name: unknown, key?: string): void {
    if (key !== undefined) {
      if (this.toolKeys.has(key)) return;
      if (this.toolKeys.size < MAX_TOOL_KEYS) this.toolKeys.add(key);
    }
    this.toolCalls += 1;
    const n = cleanLabel(name, MAX_TOOL_NAME_CHARS);
    if (n && this.toolNames.length < MAX_TOOL_NAMES && !this.toolNames.includes(n)) this.toolNames.push(n);
  }

  /** Anthropic Messages: `stop_reason` (body, or `message_delta.delta` in a stream) and `tool_use` blocks (body, or `content_block_start`). Only the block type and name are read. */
  private noteAnthropicMeta(root: Obj, msg: Obj): void {
    this.noteStop(msg.stop_reason);
    if (isObj(root.delta)) this.noteStop(root.delta.stop_reason);
    if (root.type === "content_block_start") this.noteAnthropicBlock(root.content_block, num(root.index));
    if (Array.isArray(msg.content)) for (const b of msg.content) this.noteAnthropicBlock(b, undefined);
  }

  /** A block is counted once by its id (or, in a stream without one, by its index), so a compat upstream that repeats it in a final message adds no second call. */
  private noteAnthropicBlock(b: unknown, index: number | undefined): void {
    if (!isObj(b)) return;
    if (b.type !== "tool_use" && b.type !== "server_tool_use" && b.type !== "mcp_tool_use") return;
    const id = text(b.id);
    this.noteTool(b.name, id !== undefined ? `a:${id}` : index !== undefined ? `a:#${index}` : undefined);
  }

  /**
   * OpenAI Responses and Codex: the terminal `status` (or the reason of an `incomplete` one), and tool calls as output
   * items (`function_call`, `custom_tool_call`, `web_search_call`, ...). A call seen in `output_item.added`, `.done` and the
   * final `output` list is counted once, by item id, call id or output index.
   */
  private noteResponsesMeta(root: Obj, r: Obj): void {
    const status = text(r.status);
    if (status === "completed" || status === "incomplete" || status === "failed" || status === "cancelled") {
      const reason = status === "incomplete" && isObj(r.incomplete_details) ? text(r.incomplete_details.reason) : undefined;
      this.noteStop(reason ?? status);
    }
    if ((root.type === "response.output_item.added" || root.type === "response.output_item.done") && isObj(root.item)) this.noteResponsesItem(root.item, num(root.output_index));
    if (Array.isArray(r.output)) r.output.forEach((item, i) => this.noteResponsesItem(item, i));
  }

  private noteResponsesItem(item: unknown, index: number | undefined): void {
    if (!isObj(item)) return;
    const type = text(item.type);
    if (!type || !type.endsWith("_call")) return; // reasoning and message items are not tool calls
    const id = text(item.id) ?? text(item.call_id);
    this.noteTool(text(item.name) ?? type, id !== undefined ? `r:${id}` : `r:#${index ?? this.toolCalls}`);
  }

  /** Chat Completions: `finish_reason`, and `tool_calls` of a message (body) or a delta (stream, counted once per choice and call index). */
  private noteChatMeta(root: Obj): void {
    if (!Array.isArray(root.choices)) return;
    root.choices.forEach((choice, ci) => {
      if (!isObj(choice)) return;
      this.noteStop(choice.finish_reason);
      const m = isObj(choice.delta) ? choice.delta : isObj(choice.message) ? choice.message : undefined;
      if (!m || !Array.isArray(m.tool_calls)) return;
      const choiceIndex = num(choice.index) ?? ci;
      m.tool_calls.forEach((tc, j) => {
        if (!isObj(tc)) return;
        // Some compatible providers leave out `index`: their calls are told apart by id, then by position.
        const at = num(tc.index);
        const id = text(tc.id);
        this.noteTool(isObj(tc.function) ? tc.function.name : undefined, `c:${choiceIndex}:${at !== undefined ? at : id !== undefined ? `id:${id}` : j}`);
      });
    });
  }

  private setOpenAi(prompt: number, output: number | undefined, cached: number | undefined): void {
    this.found = true;
    const read = Math.min(cached ?? 0, prompt);
    this.counts.inputTokens = prompt - read;
    this.counts.cacheReadTokens = read;
    this.counts.cacheWriteTokens = 0;
    this.counts.outputTokens = output ?? 0;
  }
}

/**
 * Estimated USD cost, or undefined for an unknown model. Z.AI prices
 * cache reads at their cached-input rate (writes at the input rate); other
 * providers use the chat list prices with separate cache rates.
 */
export function estimateCost(provider: GatewayProvider, c: UsageCounts): number | undefined {
  if (provider === "localllm" || provider === "basalt") return 0;
  if (!c.model) return undefined;
  if (provider === "zai" && isUnknownZaiClaudeModel(c.model)) return undefined;
  // A Claude name sent to Z.ai or Kimi is what the client sent, not what ran: price the model the route serves (routeUpstreamModel).
  const model = routeUpstreamModel(provider, c.model);
  if (provider === "zai") {
    // The Z.ai table first; a Z.ai model that it lacks falls to the vendor chat list instead of staying unpriced.
    return (
      estimateDetailedModelTokenCost("zai", model, c.inputTokens, c.outputTokens, c.cacheReadTokens, c.cacheWriteTokens) ??
      estimateChatModelTokenCost(model, c.inputTokens, c.outputTokens, c.cacheReadTokens, c.cacheWriteTokens)
    );
  }
  if (provider === "opencode") {
    const priced = estimateDetailedModelTokenCost("opencode", model, c.inputTokens, c.outputTokens, c.cacheReadTokens, c.cacheWriteTokens);
    if (priced !== undefined) return priced;
  }
  if (provider === "bedrock") {
    // Bedrock on-demand rates (the full id first, so a regional profile keeps its own rate); a model that the table lacks falls back to the chat list.
    const priced = estimateBedrockTokenCost(c.model, c.inputTokens, c.outputTokens, c.cacheReadTokens, c.cacheWriteTokens);
    if (priced !== undefined) return priced;
  }
  return estimateChatModelTokenCost(model, c.inputTokens, c.outputTokens, c.cacheReadTokens, c.cacheWriteTokens);
}

const warnedModels = new Set<string>();

/** Logs one JSON warning per model per process when a model has no price anywhere. */
export function warnUnpricedModelOnce(provider: string, model: string, sink: (line: string) => void = (l) => console.warn(l)): void {
  const key = `${provider}\u0000${model}`;
  if (warnedModels.has(key)) return;
  warnedModels.add(key);
  sink(JSON.stringify({ event: "unpriced_model", provider, model }));
}

/** estimateCost plus a once-per-model warning when the model is unknown but carried tokens. */
export function estimateCostWarn(provider: GatewayProvider, c: UsageCounts, sink?: (line: string) => void): number | undefined {
  const cost = estimateCost(provider, c);
  if (cost === undefined && c.model && c.inputTokens + c.outputTokens + c.cacheReadTokens + c.cacheWriteTokens > 0) warnUnpricedModelOnce(provider, c.model, sink);
  return cost;
}

export interface NullCostGroup {
  provider: GatewayProvider;
  identity: string;
  app: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  requests: number;
}

/** Prices stored NULL-cost rows from their tokens and model at read time. Returns the cost to add and the rows that stay unpriced. */
export function priceNullCostGroup(g: NullCostGroup): { cost: number; unpriced: number } {
  const tokens = g.inputTokens + g.outputTokens + g.cacheReadTokens + g.cacheWriteTokens;
  if (tokens <= 0) return { cost: 0, unpriced: 0 };
  const cost = g.model ? estimateCostWarn(g.provider, { ...g, model: g.model }) : undefined;
  return cost === undefined ? { cost: 0, unpriced: g.requests } : { cost, unpriced: 0 };
}
