import { errorTag } from "./ledger-buffer.ts";

const DEFAULT_SERVICE_NAME = "ais-gateway";
const DEFAULT_MAX_QUEUE_SIZE = 2_048;
const DEFAULT_MAX_BATCH_SIZE = 128;
const DEFAULT_FLUSH_INTERVAL_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000;
const MAX_META_LEN = 128;

/** W3C Trace Context traceparent: version-traceId-parentSpanId-traceFlags (lowercase hex). */
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

/** Patterns that indicate a credential or token, which must never enter span metadata. */
const SECRET_PATTERN = /\b(?:aisg_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{16,}|Bearer\s+\S+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/i;

export interface TraceContext {
  traceId: string;
  parentSpanId?: string;
  traceFlags: string;
}

export interface RequestTrace {
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly parentSpanId?: string;
  readonly traceFlags: string;
  nextAttempt(): number;
}

export interface RootSpanInput {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeMs: number;
  endTimeMs: number;
  provider: string;
  model?: string;
  app: string;
  identity: string;
  routeKind: string;
  httpStatus: number;
  status: string;
  reason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

export interface AttemptSpanInput {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  startTimeMs: number;
  endTimeMs: number;
  provider: string;
  model?: string;
  app: string;
  identity: string;
  attempt: number;
  httpStatus?: number;
  error?: boolean;
  reason?: string;
}

export interface OtelExporterOptions {
  endpoint: string;
  serviceName?: string;
  maxQueueSize?: number;
  maxBatchSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
  shutdownTimeoutMs?: number;
  fetch?: typeof fetch;
  onWarn?: (message: string) => void;
}

type OtlpAttributeValue = { stringValue: string } | { intValue: string };
interface OtlpKeyValue {
  key: string;
  value: OtlpAttributeValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  status: {
    code: number;
    message?: string;
  };
}

export interface OtlpExportPayload {
  resourceSpans: Array<{
    resource: {
      attributes: OtlpKeyValue[];
    };
    scopeSpans: Array<{
      scope: {
        name: string;
        version: string;
      };
      spans: OtlpSpan[];
    }>;
  }>;
}

const SPAN_KIND_SERVER = 2;
const SPAN_KIND_CLIENT = 3;
const STATUS_CODE_OK = 1;
const STATUS_CODE_ERROR = 2;

function randomHex(bytes: number, forbidden: string): string {
  const buf = new Uint8Array(bytes);
  for (let i = 0; i < 4; i++) {
    crypto.getRandomValues(buf);
    let hex = "";
    for (let j = 0; j < buf.length; j++) {
      hex += (buf[j] as number).toString(16).padStart(2, "0");
    }
    if (hex !== forbidden) return hex;
  }
  return "0".repeat(bytes * 2 - 1) + "1";
}

/** Generates a non-zero 16-byte lowercase hex trace ID. */
export function randomTraceId(): string {
  return randomHex(16, ZERO_TRACE_ID);
}

/** Generates a non-zero 8-byte lowercase hex span ID. */
export function randomSpanId(): string {
  return randomHex(8, ZERO_SPAN_ID);
}

/**
 * Parses a W3C `traceparent` header (`00-<traceId>-<parentSpanId>-<flags>`).
 * Returns undefined when the header is absent or malformed.
 */
export function parseTraceparent(header: string | null | undefined): TraceContext | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return undefined;
  const version = match[1] as string;
  const traceId = match[2] as string;
  const parentSpanId = match[3] as string;
  const traceFlags = match[4] as string;
  if (version !== "00") return undefined;
  if (traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) return undefined;
  return { traceId, parentSpanId, traceFlags };
}

/** Formats a W3C `traceparent` header value. */
export function formatTraceparent(traceId: string, spanId: string, traceFlags = "01"): string {
  return `00-${traceId}-${spanId}-${traceFlags}`;
}

/**
 * Resolves the OTLP/HTTP traces endpoint from the environment.
 * Returns undefined when neither variable is set or the URL is invalid.
 */
export function resolveOtlpTracesEndpoint(env: Record<string, string | undefined> = process.env): string | undefined {
  const tracesRaw = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  if (tracesRaw) {
    try {
      const parsed = new URL(tracesRaw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
      return parsed.toString();
    } catch {
      return undefined;
    }
  }
  const baseRaw = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!baseRaw) return undefined;
  try {
    const parsed = new URL(baseRaw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    if (!cleanPath.endsWith("/v1/traces")) {
      parsed.pathname = `${cleanPath}/v1/traces`;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** Converts epoch milliseconds to an integer nanosecond string without float precision loss. */
export function msToUnixNanoString(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs < 0) return "0";
  const wholeMs = Math.floor(epochMs);
  const fracNs = Math.round((epochMs - wholeMs) * 1_000_000);
  return (BigInt(wholeMs) * 1_000_000n + BigInt(fracNs)).toString();
}

/** Sanitises a metadata attribute value: trims, strips control characters, blocks secret patterns, and caps length. */
function safeMetaString(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").trim();
  if (!cleaned) return undefined;
  if (SECRET_PATTERN.test(cleaned)) return "[redacted]";
  return cleaned.length > MAX_META_LEN ? cleaned.slice(0, MAX_META_LEN) : cleaned;
}

function strAttr(key: string, value: string | undefined): OtlpKeyValue | undefined {
  const safe = safeMetaString(value);
  return safe !== undefined ? { key, value: { stringValue: safe } } : undefined;
}

function intAttr(key: string, value: number | undefined): OtlpKeyValue | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return { key, value: { intValue: String(Math.trunc(value)) } };
}

function compactAttrs(items: Array<OtlpKeyValue | undefined>): OtlpKeyValue[] {
  const out: OtlpKeyValue[] = [];
  for (const item of items) if (item !== undefined) out.push(item);
  return out;
}

/**
 * Dependency-free, bounded, async OTLP/HTTP JSON span exporter.
 * Never throws into the request path and never blocks streaming responses.
 */
export class OtelExporter {
  private queue: OtlpSpan[] = [];
  private droppedCount = 0;
  private exportedCount = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private inflight: Promise<void> | undefined;
  private closed = false;

  readonly endpoint: string;
  private readonly serviceName: string;
  private readonly maxQueueSize: number;
  private readonly maxBatchSize: number;
  private readonly timeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly onWarn: (message: string) => void;

  constructor(opts: OtelExporterOptions) {
    this.endpoint = opts.endpoint;
    this.serviceName = safeMetaString(opts.serviceName) ?? DEFAULT_SERVICE_NAME;
    this.maxQueueSize = Math.max(1, opts.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.maxBatchSize = Math.max(1, opts.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
    this.timeoutMs = Math.max(100, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.shutdownTimeoutMs = Math.max(100, opts.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
    this.fetchFn = opts.fetch ?? fetch;
    this.onWarn = opts.onWarn ?? ((message) => console.warn(message));

    const flushMs = Math.max(50, opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.timer = setInterval(() => void this.flush(), flushMs);
    this.timer.unref?.();
  }

  get depth(): number {
    return this.queue.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }

  get exported(): number {
    return this.exportedCount;
  }

  /** Creates trace context for one incoming gateway request. */
  startRequest(traceparentHeader: string | null | undefined): RequestTrace {
    const incoming = parseTraceparent(traceparentHeader);
    const traceId = incoming?.traceId ?? randomTraceId();
    const parentSpanId = incoming?.parentSpanId;
    const traceFlags = incoming?.traceFlags ?? "01";
    const rootSpanId = randomSpanId();
    let attempts = 0;
    return {
      traceId,
      rootSpanId,
      ...(parentSpanId !== undefined ? { parentSpanId } : {}),
      traceFlags,
      nextAttempt: () => ++attempts,
    };
  }

  /** Enqueues a metadata-only root span for one gateway request. Never throws. */
  recordRootSpan(input: RootSpanInput): void {
    try {
      const endMs = Math.max(input.startTimeMs, input.endTimeMs);
      const isError = input.status !== "ok" || input.httpStatus >= 400;
      const reasonSafe = safeMetaString(input.reason);
      const attributes = compactAttrs([
        strAttr("gen_ai.system", input.provider),
        strAttr("gen_ai.provider.name", input.provider),
        strAttr("gen_ai.request.model", input.model),
        strAttr("ais.app", input.app),
        strAttr("ais.identity", input.identity),
        strAttr("ais.route_kind", input.routeKind),
        intAttr("http.response.status_code", input.httpStatus),
        strAttr("ais.status", input.status),
        strAttr("ais.reason", input.reason),
        intAttr("gen_ai.usage.input_tokens", input.usage?.inputTokens),
        intAttr("gen_ai.usage.output_tokens", input.usage?.outputTokens),
        intAttr("gen_ai.usage.cache_read.input_tokens", input.usage?.cacheReadTokens),
        intAttr("gen_ai.usage.cache_creation.input_tokens", input.usage?.cacheWriteTokens),
      ]);
      this.enqueue({
        traceId: input.traceId,
        spanId: input.spanId,
        ...(input.parentSpanId !== undefined ? { parentSpanId: input.parentSpanId } : {}),
        name: "gen_ai.request",
        kind: SPAN_KIND_SERVER,
        startTimeUnixNano: msToUnixNanoString(input.startTimeMs),
        endTimeUnixNano: msToUnixNanoString(endMs),
        attributes,
        status: isError
          ? { code: STATUS_CODE_ERROR, ...(reasonSafe ? { message: reasonSafe } : { message: safeMetaString(input.status) ?? "error" }) }
          : { code: STATUS_CODE_OK },
      });
    } catch {
      // Telemetry must never disrupt the request path.
    }
  }

  /** Enqueues a metadata-only child span for one upstream attempt. Never throws. */
  recordAttemptSpan(input: AttemptSpanInput): void {
    try {
      const endMs = Math.max(input.startTimeMs, input.endTimeMs);
      const isError = input.error === true || (input.httpStatus !== undefined && input.httpStatus >= 400);
      const reasonSafe = safeMetaString(input.reason);
      const attributes = compactAttrs([
        strAttr("gen_ai.system", input.provider),
        strAttr("gen_ai.provider.name", input.provider),
        strAttr("gen_ai.request.model", input.model),
        strAttr("ais.app", input.app),
        strAttr("ais.identity", input.identity),
        intAttr("ais.attempt", input.attempt),
        intAttr("http.response.status_code", input.httpStatus),
        strAttr("ais.reason", input.reason),
      ]);
      this.enqueue({
        traceId: input.traceId,
        spanId: input.spanId,
        parentSpanId: input.parentSpanId,
        name: "gen_ai.upstream.attempt",
        kind: SPAN_KIND_CLIENT,
        startTimeUnixNano: msToUnixNanoString(input.startTimeMs),
        endTimeUnixNano: msToUnixNanoString(endMs),
        attributes,
        status: isError
          ? { code: STATUS_CODE_ERROR, ...(reasonSafe ? { message: reasonSafe } : {}) }
          : { code: STATUS_CODE_OK },
      });
    } catch {
      // Telemetry must never disrupt the request path.
    }
  }

  private enqueue(span: OtlpSpan): void {
    if (this.closed) {
      this.droppedCount += 1;
      return;
    }
    this.queue.push(span);
    const over = this.queue.length - this.maxQueueSize;
    if (over > 0) {
      this.queue.splice(0, over);
      this.droppedCount += over;
    }
    if (this.queue.length >= this.maxBatchSize && !this.inflight) {
      void this.flush();
    }
  }

  /** Exports all queued spans in batches. Never rejects. */
  flush(): Promise<void> {
    if (!this.inflight) {
      this.inflight = this.drain().finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  private buildPayload(spans: OtlpSpan[]): OtlpExportPayload {
    return {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: this.serviceName } }],
          },
          scopeSpans: [
            {
              scope: {
                name: "ais-gateway",
                version: "1.0.0",
              },
              spans,
            },
          ],
        },
      ],
    };
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.maxBatchSize);
      const payload = this.buildPayload(batch);
      try {
        const res = await this.fetchFn(this.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        await res.body?.cancel().catch(() => undefined);
        if (!res.ok) {
          this.droppedCount += batch.length;
          this.onWarn(`gateway otel export failed: HTTP ${res.status}`);
          return;
        }
        this.exportedCount += batch.length;
      } catch (err) {
        this.droppedCount += batch.length;
        this.onWarn(`gateway otel export failed: ${errorTag(err)}`);
        return;
      }
    }
  }

  /** Stops the flush timer and flushes remaining spans within a bounded timeout. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.queue.length > 0 || this.inflight) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.flush(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.shutdownTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (this.queue.length > 0) {
      this.droppedCount += this.queue.length;
      this.queue = [];
    }
  }
}

/**
 * Creates an OtelExporter when OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or
 * OTEL_EXPORTER_OTLP_ENDPOINT is set, otherwise returns undefined (disabled).
 */
export function createOtelExporterFromEnv(
  env: Record<string, string | undefined> = process.env,
  opts: Omit<OtelExporterOptions, "endpoint"> = {},
): OtelExporter | undefined {
  const endpoint = resolveOtlpTracesEndpoint(env);
  if (!endpoint) return undefined;
  const serviceName = opts.serviceName ?? (env.OTEL_SERVICE_NAME?.trim() || DEFAULT_SERVICE_NAME);
  return new OtelExporter({ ...opts, endpoint, serviceName });
}
