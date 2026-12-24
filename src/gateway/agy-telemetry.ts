import { createHash } from "node:crypto";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import { validSessionText } from "./session-usage.ts";
import { HISTORICAL_INGEST_APP } from "./historical-ingest.ts";
import { cleanLabel } from "./usage.ts";
import { normalizeThoughtLevel, splitModelThoughtLevel, type ThoughtLevel } from "./telemetry-labels.ts";

/**
 * Out-of-band telemetry and quota snapshot contract for direct-OAuth `agy` instances.
 *
 * Usage events come from `agy`'s `PostInvocation` hook (or `transcript.jsonl` / ACP turn events)
 * and are posted to `POST /telemetry/agy/usage`. Quota snapshots come from low-frequency
 * `agy usage --json` runs and are posted to `POST /telemetry/agy/quota`.
 *
 * Security & privacy:
 * - Only structured metadata and token counts are accepted. Prompt text, model output, tool
 *   inputs/outputs, tokens, and credentials are never stored or logged.
 * - Every field is strictly bounded and validated.
 */

export const AGY_TELEMETRY_USAGE_PATH = "/telemetry/agy/usage";
export const AGY_TELEMETRY_QUOTA_PATH = "/telemetry/agy/quota";
export const AGY_TELEMETRY_TOKEN_ENV = "AIS_GATEWAY_AGY_TELEMETRY_TOKEN";
export const AGY_TELEMETRY_DEFAULT_APP = "agy-direct";
export const AGY_TELEMETRY_DEFAULT_CLIENT = "agy-post-invocation";
export const AGY_TELEMETRY_MAX_BATCH = 200;
export const AGY_TELEMETRY_MAX_BODY_BYTES = 512 * 1024;
export const AGY_TELEMETRY_DEFAULT_TIMEOUT_MS = 3_000;

const MAX_TOKENS = 100_000_000;
const MAX_LATENCY_MS = 86_400_000;
const MAX_TOOL_CALLS = 10_000;
const MAX_TOOL_NAMES = 32;
const MAX_TOOL_NAME_CHARS = 64;
const MAX_FUTURE_MS = 5 * 60_000;
const MAX_USAGE_AGE_MS = 90 * 86_400_000;
const MAX_QUOTA_AGE_MS = 24 * 3_600_000;
const MAX_RESETS_FUTURE_MS = 35 * 86_400_000;

const IDENTITY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/;
const APP_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CTRL_RE = /[\u0000-\u001f\u007f]/;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validated out-of-band `agy` usage event ready to persist into `gateway_usage`. */
export interface AgyUsageEvent {
  eventKey: string;
  identity: string;
  sessionId: string;
  invocationId: string;
  model: string;
  requestedModel: string;
  thoughtLevel: ThoughtLevel;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens?: number;
  timestamp: string;
  app: string;
  client: string;
  project?: string;
  status: "ok" | "error" | "aborted";
  httpStatus: number;
  latencyMs: number;
  streamed: boolean;
  stopReason?: string;
  toolCalls?: number;
  toolNames?: string[];
  toolErrors?: number;
}

/** Input shape accepted by the client helper and `POST /telemetry/agy/usage`. */
export interface AgyUsageEventInput {
  identity: string;
  session_id: string;
  invocation_id?: string;
  step_index?: number;
  model: string;
  requested_model?: string;
  thought_level?: string;
  thinking_level?: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  thought_tokens?: number;
  reasoning_tokens?: number;
  timestamp?: string;
  project?: string;
  app?: string;
  client?: string;
  status?: "ok" | "error" | "aborted";
  http_status?: number;
  latency_ms?: number;
  streamed?: boolean;
  stop_reason?: string;
  tool_calls?: number;
  tool_names?: string[];
  tool_errors?: number;
}

export interface AgyQuotaWindow {
  label: "five-hour" | "seven-day";
  utilization: number;
  resetsAt?: string;
  model: "Gemini" | "Third-party";
}

/** Validated low-frequency `agy usage --json` quota snapshot. */
export interface AgyQuotaSnapshot {
  identity: string;
  observedAt: string;
  observedAtMs: number;
  windows: AgyQuotaWindow[];
  note?: string;
}

export interface AgyQuotaWindowInput {
  label?: "five-hour" | "seven-day" | "5h" | "weekly";
  utilization?: number;
  used_percent?: number;
  remaining_percent?: number;
  remaining_fraction?: number;
  resets_at?: string;
  reset_time?: string;
  model?: string;
}

export interface AgyQuotaSnapshotInput {
  identity: string;
  observed_at?: string;
  five_hour?: AgyQuotaWindowInput;
  seven_day?: AgyQuotaWindowInput;
  weekly?: AgyQuotaWindowInput;
  windows?: AgyQuotaWindowInput[];
  note?: string;
}

/** Deterministic idempotency key for `(identity, sessionId, invocationId)`. */
export function agyEventKey(identity: string, sessionId: string, invocationId: string): string {
  const digest = createHash("sha256").update(`${identity}\u0000${sessionId}\u0000${invocationId}`).digest("hex");
  return `agy-oob:${digest}`;
}

function readCleanString(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  if (trimmed.length === 0 || trimmed.length > max || CTRL_RE.test(trimmed)) return undefined;
  return trimmed;
}

function readBoundedInt(v: unknown, min: number, max: number): number | undefined {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) return undefined;
  return v;
}

function readOptionalIso(v: unknown, nowMs: number, maxAgeMs: number, maxFutureMs: number): { ok: true; iso?: string; ms?: number } | { ok: false; error: string } {
  if (v === undefined || v === null || v === "") return { ok: true };
  if (typeof v !== "string" || v.length > 64 || CTRL_RE.test(v)) return { ok: false, error: "must be an ISO-8601 timestamp" };
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return { ok: false, error: "must be a valid ISO-8601 timestamp" };
  if (ms > nowMs + maxFutureMs) return { ok: false, error: "must not be far in the future" };
  if (ms < nowMs - maxAgeMs) return { ok: false, error: "is too old" };
  return { ok: true, iso: new Date(ms).toISOString(), ms };
}

function parseSingleUsageEvent(raw: unknown, index: number, nowMs: number, headerProject: string | undefined): AgyUsageEvent | string {
  const prefix = `events[${index}]`;
  if (!isRec(raw)) return `${prefix} must be an object`;

  const identity = readCleanString(raw.identity, 128);
  if (!identity || !IDENTITY_RE.test(identity)) return `${prefix}.identity must be 1 to 128 safe identifier characters`;

  const rawSession = raw.session_id ?? raw.sessionId;
  const sessionId = typeof rawSession === "string" && validSessionText(rawSession.trim()) && rawSession.trim().length <= 256 ? rawSession.trim() : undefined;
  if (!sessionId) return `${prefix}.session_id is required and must be a valid session identifier`;

  const rawInvocation = raw.invocation_id ?? raw.invocationId;
  const rawStep = raw.step_index ?? raw.stepIndex;
  let invocationId: string | undefined;
  if (rawInvocation !== undefined && rawInvocation !== null && rawInvocation !== "") {
    invocationId = readCleanString(rawInvocation, 256);
    if (!invocationId) return `${prefix}.invocation_id must be 1 to 256 characters with no control characters`;
  } else if (rawStep !== undefined && rawStep !== null) {
    const step = readBoundedInt(rawStep, 0, 10_000_000);
    if (step === undefined) return `${prefix}.step_index must be a non-negative integer`;
    invocationId = `step:${step}`;
  } else {
    return `${prefix}.invocation_id or ${prefix}.step_index is required`;
  }

  const model = readCleanString(raw.model, 128);
  if (!model) return `${prefix}.model is required (1 to 128 characters)`;

  const rawReqModel = raw.requested_model ?? raw.requestedModel;
  let requestedModel = model;
  if (rawReqModel !== undefined && rawReqModel !== null && rawReqModel !== "") {
    const parsed = readCleanString(rawReqModel, 128);
    if (!parsed) return `${prefix}.requested_model must be 1 to 128 characters`;
    requestedModel = parsed;
  }

  const rawThoughtLevel = raw.thought_level ?? raw.thoughtLevel ?? raw.thinking_level ?? raw.thinkingLevel;
  let thoughtLevel: ThoughtLevel;
  if (rawThoughtLevel !== undefined && rawThoughtLevel !== null && rawThoughtLevel !== "") {
    const parsedLevel = readCleanString(rawThoughtLevel, 32);
    if (!parsedLevel) return `${prefix}.thought_level must be 1 to 32 characters`;
    thoughtLevel = normalizeThoughtLevel(parsedLevel);
  } else {
    thoughtLevel = splitModelThoughtLevel(requestedModel).thoughtLevel ?? splitModelThoughtLevel(model).thoughtLevel ?? "none";
  }

  const rawInput = raw.input_tokens ?? raw.inputTokens;
  const inputTokens = readBoundedInt(rawInput, 0, MAX_TOKENS);
  if (inputTokens === undefined) return `${prefix}.input_tokens must be an integer from 0 to ${MAX_TOKENS}`;

  const rawOutput = raw.output_tokens ?? raw.outputTokens;
  const outputTokens = readBoundedInt(rawOutput, 0, MAX_TOKENS);
  if (outputTokens === undefined) return `${prefix}.output_tokens must be an integer from 0 to ${MAX_TOKENS}`;

  const rawCacheRead = raw.cache_read_tokens ?? raw.cacheReadTokens ?? 0;
  const cacheReadTokens = readBoundedInt(rawCacheRead, 0, MAX_TOKENS);
  if (cacheReadTokens === undefined) return `${prefix}.cache_read_tokens must be an integer from 0 to ${MAX_TOKENS}`;

  const rawCacheWrite = raw.cache_write_tokens ?? raw.cacheWriteTokens ?? 0;
  const cacheWriteTokens = readBoundedInt(rawCacheWrite, 0, MAX_TOKENS);
  if (cacheWriteTokens === undefined) return `${prefix}.cache_write_tokens must be an integer from 0 to ${MAX_TOKENS}`;

  const rawThought = raw.thought_tokens ?? raw.thoughtTokens ?? raw.reasoning_tokens ?? raw.reasoningTokens;
  let reasoningTokens: number | undefined;
  if (rawThought !== undefined && rawThought !== null) {
    reasoningTokens = readBoundedInt(rawThought, 0, MAX_TOKENS);
    if (reasoningTokens === undefined) return `${prefix}.thought_tokens must be an integer from 0 to ${MAX_TOKENS}`;
  }

  const tsRes = readOptionalIso(raw.timestamp ?? raw.ts, nowMs, MAX_USAGE_AGE_MS, MAX_FUTURE_MS);
  if (!tsRes.ok) return `${prefix}.timestamp ${tsRes.error}`;
  const timestamp = tsRes.iso ?? new Date(nowMs).toISOString();

  let project: string | undefined;
  if (raw.project !== undefined && raw.project !== null && raw.project !== "") {
    if (typeof raw.project !== "string") return `${prefix}.project must be an org/repo label`;
    project = validProjectLabel(raw.project);
    if (!project) return `${prefix}.project must be a valid org/repo label`;
  } else if (headerProject) {
    project = headerProject;
  }

  let app = AGY_TELEMETRY_DEFAULT_APP;
  if (raw.app !== undefined && raw.app !== null && raw.app !== "") {
    const parsedApp = readCleanString(raw.app, 64);
    if (!parsedApp || !APP_RE.test(parsedApp) || parsedApp === HISTORICAL_INGEST_APP) {
      return `${prefix}.app must be a valid gateway app label`;
    }
    app = parsedApp;
  }

  let client = AGY_TELEMETRY_DEFAULT_CLIENT;
  if (raw.client !== undefined && raw.client !== null && raw.client !== "") {
    const parsedClient = readCleanString(raw.client, 64);
    if (!parsedClient) return `${prefix}.client must be 1 to 64 characters`;
    client = parsedClient;
  }

  let status: "ok" | "error" | "aborted" = "ok";
  if (raw.status !== undefined && raw.status !== null && raw.status !== "") {
    if (raw.status !== "ok" && raw.status !== "error" && raw.status !== "aborted") {
      return `${prefix}.status must be ok, error, or aborted`;
    }
    status = raw.status;
  }

  const defaultHttp = status === "ok" ? 200 : status === "aborted" ? 499 : 500;
  const rawHttp = raw.http_status ?? raw.httpStatus ?? defaultHttp;
  const httpStatus = readBoundedInt(rawHttp, 0, 599);
  if (httpStatus === undefined) return `${prefix}.http_status must be an integer from 0 to 599`;

  const rawLatency = raw.latency_ms ?? raw.latencyMs ?? raw.duration_ms ?? raw.durationMs ?? 0;
  const latencyMs = readBoundedInt(rawLatency, 0, MAX_LATENCY_MS);
  if (latencyMs === undefined) return `${prefix}.latency_ms must be an integer from 0 to ${MAX_LATENCY_MS}`;

  let streamed = true;
  if (raw.streamed !== undefined && raw.streamed !== null) {
    if (typeof raw.streamed !== "boolean") return `${prefix}.streamed must be a boolean`;
    streamed = raw.streamed;
  }

  const rawStop = raw.stop_reason ?? raw.stopReason;
  let stopReason: string | undefined;
  if (rawStop !== undefined && rawStop !== null && rawStop !== "") {
    if (typeof rawStop !== "string") return `${prefix}.stop_reason must be a string`;
    stopReason = cleanLabel(rawStop, 64);
  }

  const rawToolCalls = raw.tool_calls ?? raw.toolCalls;
  let toolCalls: number | undefined;
  if (rawToolCalls !== undefined && rawToolCalls !== null) {
    toolCalls = readBoundedInt(rawToolCalls, 0, MAX_TOOL_CALLS);
    if (toolCalls === undefined) return `${prefix}.tool_calls must be an integer from 0 to ${MAX_TOOL_CALLS}`;
  }

  const rawToolErrors = raw.tool_errors ?? raw.toolErrors;
  let toolErrors: number | undefined;
  if (rawToolErrors !== undefined && rawToolErrors !== null) {
    toolErrors = readBoundedInt(rawToolErrors, 0, MAX_TOOL_CALLS);
    if (toolErrors === undefined) return `${prefix}.tool_errors must be an integer from 0 to ${MAX_TOOL_CALLS}`;
  }

  const rawToolNames = raw.tool_names ?? raw.toolNames;
  let toolNames: string[] | undefined;
  if (rawToolNames !== undefined && rawToolNames !== null) {
    if (!Array.isArray(rawToolNames) || rawToolNames.length > MAX_TOOL_NAMES) {
      return `${prefix}.tool_names must be an array of at most ${MAX_TOOL_NAMES} strings`;
    }
    const dedup = new Set<string>();
    for (const item of rawToolNames) {
      const cleaned = readCleanString(item, MAX_TOOL_NAME_CHARS);
      if (!cleaned) return `${prefix}.tool_names entries must be 1 to ${MAX_TOOL_NAME_CHARS} characters`;
      dedup.add(cleaned);
    }
    if (dedup.size > 0) toolNames = [...dedup];
  }

  return {
    eventKey: agyEventKey(identity, sessionId, invocationId),
    identity,
    sessionId,
    invocationId,
    model,
    requestedModel,
    thoughtLevel,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    timestamp,
    app,
    client,
    ...(project ? { project } : {}),
    status,
    httpStatus,
    latencyMs,
    streamed,
    ...(stopReason ? { stopReason } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(toolNames ? { toolNames } : {}),
    ...(toolErrors !== undefined ? { toolErrors } : {}),
  };
}

/** Validates a `POST /telemetry/agy/usage` body (either a single event or `{ events: [...] }`). */
export function parseAgyUsagePayload(raw: unknown, opts: { now: Date; headerProject?: string }): AgyUsageEvent[] | string {
  if (!isRec(raw)) return "request body must be a JSON object";
  const headerProject = opts.headerProject ? validProjectLabel(opts.headerProject) : undefined;
  const list = Array.isArray(raw.events) ? raw.events : raw.events === undefined ? [raw] : undefined;
  if (!list) return "events must be an array";
  if (list.length === 0) return "events must not be empty";
  if (list.length > AGY_TELEMETRY_MAX_BATCH) return `events must hold at most ${AGY_TELEMETRY_MAX_BATCH} entries`;

  const nowMs = opts.now.getTime();
  const out: AgyUsageEvent[] = [];
  for (let i = 0; i < list.length; i++) {
    const parsed = parseSingleUsageEvent(list[i], i, nowMs, headerProject);
    if (typeof parsed === "string") return parsed;
    out.push(parsed);
  }
  return out;
}

function normalizeWindowLabel(v: unknown): "five-hour" | "seven-day" | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  if (s === "five-hour" || s === "5h" || s === "5-hour" || s === "session") return "five-hour";
  if (s === "seven-day" || s === "7d" || s === "weekly" || s === "week") return "seven-day";
  return undefined;
}

function normalizeWindowModel(v: unknown): "Gemini" | "Third-party" | undefined {
  if (v === undefined || v === null || v === "") return "Gemini";
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  if (s === "gemini") return "Gemini";
  if (s === "third-party" || s === "third_party" || s === "3p") return "Third-party";
  return undefined;
}

function parseUtilization(raw: Rec): number | string {
  const used = raw.utilization ?? raw.used_percent ?? raw.usedPercent;
  if (used !== undefined && used !== null) {
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) {
      return "utilization must be a number from 0 to 100";
    }
    return Math.round(used * 100) / 100;
  }
  const remPct = raw.remaining_percent ?? raw.remainingPercent;
  if (remPct !== undefined && remPct !== null) {
    if (typeof remPct !== "number" || !Number.isFinite(remPct) || remPct < 0 || remPct > 100) {
      return "remaining_percent must be a number from 0 to 100";
    }
    return Math.round((100 - remPct) * 100) / 100;
  }
  const remFrac = raw.remaining_fraction ?? raw.remainingFraction;
  if (remFrac !== undefined && remFrac !== null) {
    if (typeof remFrac !== "number" || !Number.isFinite(remFrac) || remFrac < 0 || remFrac > 1) {
      return "remaining_fraction must be a number from 0 to 1";
    }
    return Math.round((1 - remFrac) * 10000) / 100;
  }
  return "window must include utilization, used_percent, remaining_percent, or remaining_fraction";
}

function parseQuotaWindow(raw: unknown, fallbackLabel: "five-hour" | "seven-day" | undefined, field: string, nowMs: number): AgyQuotaWindow | string {
  if (!isRec(raw)) return `${field} must be an object`;
  const label = normalizeWindowLabel(raw.label ?? raw.window ?? raw.id) ?? fallbackLabel;
  if (!label) return `${field}.label must be five-hour (5h) or seven-day (weekly)`;
  const model = normalizeWindowModel(raw.model ?? raw.scope);
  if (!model) return `${field}.model must be Gemini or Third-party`;
  const utilization = parseUtilization(raw);
  if (typeof utilization === "string") return `${field}: ${utilization}`;
  const resetRaw = raw.resets_at ?? raw.resetsAt ?? raw.reset_time ?? raw.resetTime;
  const resetRes = readOptionalIso(resetRaw, nowMs, MAX_QUOTA_AGE_MS, MAX_RESETS_FUTURE_MS);
  if (!resetRes.ok) return `${field}.resets_at ${resetRes.error}`;
  return {
    label,
    utilization,
    model,
    ...(resetRes.iso ? { resetsAt: resetRes.iso } : {}),
  };
}

/** Validates a `POST /telemetry/agy/quota` body into a normalized `AgyQuotaSnapshot`. */
export function parseAgyQuotaPayload(raw: unknown, opts: { now: Date }): AgyQuotaSnapshot | string {
  if (!isRec(raw)) return "request body must be a JSON object";
  const nowMs = opts.now.getTime();

  const identity = readCleanString(raw.identity, 128);
  if (!identity || !IDENTITY_RE.test(identity)) return "identity must be 1 to 128 safe identifier characters";

  const obsRes = readOptionalIso(raw.observed_at ?? raw.observedAt ?? raw.captured_at ?? raw.capturedAt, nowMs, MAX_QUOTA_AGE_MS, MAX_FUTURE_MS);
  if (!obsRes.ok) return `observed_at ${obsRes.error}`;
  const observedAtMs = obsRes.ms ?? nowMs;
  const observedAt = obsRes.iso ?? new Date(observedAtMs).toISOString();

  const collected: AgyQuotaWindow[] = [];

  if (raw.windows !== undefined) {
    if (!Array.isArray(raw.windows) || raw.windows.length === 0 || raw.windows.length > 8) {
      return "windows must be a non-empty array of at most 8 entries";
    }
    for (let i = 0; i < raw.windows.length; i++) {
      const parsed = parseQuotaWindow(raw.windows[i], undefined, `windows[${i}]`, nowMs);
      if (typeof parsed === "string") return parsed;
      collected.push(parsed);
    }
  } else {
    const five = raw.five_hour ?? raw.fiveHour;
    const seven = raw.seven_day ?? raw.sevenDay ?? raw.weekly;
    if (five !== undefined && five !== null) {
      const parsed = parseQuotaWindow(five, "five-hour", "five_hour", nowMs);
      if (typeof parsed === "string") return parsed;
      collected.push(parsed);
    }
    if (seven !== undefined && seven !== null) {
      const parsed = parseQuotaWindow(seven, "seven-day", "seven_day", nowMs);
      if (typeof parsed === "string") return parsed;
      collected.push(parsed);
    }
  }

  if (collected.length === 0) {
    return "at least one quota window (five_hour, seven_day/weekly, or windows[]) is required";
  }

  // Deduplicate by (model, label) keeping highest utilization, then sort in Gemini page order.
  const best = new Map<string, AgyQuotaWindow>();
  for (const w of collected) {
    const key = `${w.model}\u0000${w.label}`;
    const prev = best.get(key);
    if (!prev || w.utilization > prev.utilization) best.set(key, w);
  }
  const windows = [...best.values()].sort((a, b) => {
    const g = (a.model === "Gemini" ? 0 : 1) - (b.model === "Gemini" ? 0 : 1);
    if (g !== 0) return g;
    return (a.label === "five-hour" ? 0 : 1) - (b.label === "five-hour" ? 0 : 1);
  });

  let note: string | undefined;
  if (raw.note !== undefined && raw.note !== null && raw.note !== "") {
    if (typeof raw.note !== "string") return "note must be a string";
    note = cleanLabel(raw.note, 256);
  }

  return {
    identity,
    observedAt,
    observedAtMs,
    windows,
    ...(note ? { note } : {}),
  };
}

/** Converts a validated `AgyQuotaSnapshot` into the gateway's standard Gemini `PoolUsage` shape. */
export function quotaSnapshotToPoolUsage(snap: AgyQuotaSnapshot): PoolUsage {
  const gemini = snap.windows.filter((w) => w.model === "Gemini");
  const primary = gemini.length > 0 ? gemini : snap.windows;
  const max = Math.max(...primary.map((w) => w.utilization));
  return {
    status: max >= 100 ? "rate-limited" : "live",
    windows: snap.windows.map((w) => ({
      label: w.label,
      utilization: w.utilization,
      model: w.model,
      ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
    })),
    ...(snap.note ? { note: snap.note } : {}),
    capturedAt: snap.observedAt,
  };
}

// ---------------------------------------------------------------------------
// Client-side parsers & HTTP helpers for `PostInvocation` hooks & `agy usage --json`
// ---------------------------------------------------------------------------

function nonNegInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) {
    const n = Number(v);
    if (Number.isSafeInteger(n) && n >= 0) return n;
  }
  return undefined;
}

function extractTokenCounts(obj: Rec): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens?: number;
} | undefined {
  // 1. Direct normalized snake_case / camelCase fields
  const directIn = nonNegInt(obj.input_tokens ?? obj.inputTokens);
  const directOut = nonNegInt(obj.output_tokens ?? obj.outputTokens);
  if (directIn !== undefined || directOut !== undefined) {
    const thought = nonNegInt(obj.thought_tokens ?? obj.thoughtTokens ?? obj.reasoning_tokens ?? obj.reasoningTokens);
    return {
      inputTokens: directIn ?? 0,
      outputTokens: directOut ?? 0,
      cacheReadTokens: nonNegInt(obj.cache_read_tokens ?? obj.cacheReadTokens) ?? 0,
      cacheWriteTokens: nonNegInt(obj.cache_write_tokens ?? obj.cacheWriteTokens) ?? 0,
      ...(thought !== undefined ? { thoughtTokens: thought } : {}),
    };
  }

  // 2. Gemini usageMetadata / tokenUsage / usage nested object
  const meta = (isRec(obj.usageMetadata) ? obj.usageMetadata : isRec(obj.usage_metadata) ? obj.usage_metadata : isRec(obj.tokenUsage) ? obj.tokenUsage : isRec(obj.usage) ? obj.usage : undefined);
  if (!meta) return undefined;

  const prompt = nonNegInt(meta.promptTokenCount ?? meta.prompt_token_count ?? meta.inputTokens ?? meta.input_tokens);
  const candidates = nonNegInt(meta.candidatesTokenCount ?? meta.candidates_token_count ?? meta.outputTokens ?? meta.output_tokens);
  const cached = nonNegInt(meta.cachedContentTokenCount ?? meta.cached_content_token_count ?? meta.cacheReadTokens ?? meta.cache_read_tokens) ?? 0;
  const cacheWrite = nonNegInt(meta.cacheWriteTokens ?? meta.cache_write_tokens) ?? 0;
  const thoughts = nonNegInt(meta.thoughtsTokenCount ?? meta.thoughts_token_count ?? meta.thoughtTokens ?? meta.thought_tokens ?? meta.reasoningTokens ?? meta.reasoning_tokens);

  if (prompt === undefined && candidates === undefined && cached === 0 && (thoughts ?? 0) === 0) return undefined;

  // Match src/gateway/usage.ts semantics: Gemini promptTokenCount includes cachedContentTokenCount,
  // and thoughtsTokenCount is billed as output alongside candidatesTokenCount.
  const isGeminiMeta = meta.promptTokenCount !== undefined || meta.prompt_token_count !== undefined || meta.candidatesTokenCount !== undefined || meta.candidates_token_count !== undefined;
  const inputTokens = isGeminiMeta ? Math.max(0, (prompt ?? 0) - cached) : (prompt ?? 0);
  const outputTokens = isGeminiMeta ? (candidates ?? 0) + (thoughts ?? 0) : (candidates ?? 0);

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: cached,
    cacheWriteTokens: cacheWrite,
    ...(thoughts !== undefined ? { thoughtTokens: thoughts } : {}),
  };
}

/**
 * Parses one JSONL line from `agy`'s `transcript.jsonl` into an `AgyUsageEventInput`, or
 * `undefined` if the line does not carry token usage or a model name. Never extracts prompt or
 * model response text.
 */
export function parseAgyTranscriptLine(
  line: string,
  defaults: { identity: string; sessionId?: string; project?: string; stepIndex?: number },
): AgyUsageEventInput | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRec(parsed)) return undefined;

  const counts = extractTokenCounts(parsed);
  if (!counts) return undefined;

  const model = readCleanString(parsed.model ?? parsed.modelVersion ?? parsed.model_version, 128);
  if (!model) return undefined;

  const identity = readCleanString(parsed.identity, 128) ?? defaults.identity;
  const sessionId = readCleanString(parsed.session_id ?? parsed.sessionId ?? parsed.conversation_id ?? parsed.conversationId, 256) ?? defaults.sessionId;
  if (!identity || !sessionId) return undefined;

  const invRaw = readCleanString(parsed.invocation_id ?? parsed.invocationId ?? parsed.turn_id ?? parsed.turnId ?? parsed.id, 256);
  const stepRaw = nonNegInt(parsed.step_index ?? parsed.stepIndex ?? parsed.step ?? defaults.stepIndex);
  if (!invRaw && stepRaw === undefined) return undefined;

  const ts = readCleanString(parsed.timestamp ?? parsed.ts ?? parsed.created_at ?? parsed.createdAt, 64);
  const project = readCleanString(parsed.project, 128) ?? defaults.project;
  const latency = nonNegInt(parsed.latency_ms ?? parsed.latencyMs ?? parsed.duration_ms ?? parsed.durationMs);
  const stopReason = readCleanString(parsed.stop_reason ?? parsed.stopReason ?? parsed.finish_reason ?? parsed.finishReason, 64);

  return {
    identity,
    session_id: sessionId,
    ...(invRaw ? { invocation_id: invRaw } : { step_index: stepRaw }),
    model,
    input_tokens: counts.inputTokens,
    output_tokens: counts.outputTokens,
    cache_read_tokens: counts.cacheReadTokens,
    cache_write_tokens: counts.cacheWriteTokens,
    ...(counts.thoughtTokens !== undefined ? { thought_tokens: counts.thoughtTokens } : {}),
    ...(ts ? { timestamp: ts } : {}),
    ...(project ? { project } : {}),
    ...(latency !== undefined ? { latency_ms: latency } : {}),
    ...(stopReason ? { stop_reason: stopReason } : {}),
  };
}

/**
 * Parses `agy` `PostInvocation` hook JSON (single event, `{ events: [...] }`, or raw object with
 * `usageMetadata` / `tokenUsage`) into normalized `AgyUsageEventInput[]`.
 */
export function parseAgyPostInvocationInput(
  raw: unknown,
  defaults: { identity?: string; sessionId?: string; project?: string } = {},
): AgyUsageEventInput[] {
  if (!isRec(raw)) return [];
  const list = Array.isArray(raw.events) ? raw.events : [raw];
  const out: AgyUsageEventInput[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!isRec(item)) continue;
    const identity = readCleanString(item.identity, 128) ?? defaults.identity;
    if (!identity) continue;
    const event = parseAgyTranscriptLine(JSON.stringify(item), {
      identity,
      ...(defaults.sessionId ? { sessionId: defaults.sessionId } : {}),
      ...(defaults.project ? { project: defaults.project } : {}),
    });
    if (event) out.push(event);
  }
  return out;
}

/**
 * Parses `agy usage --json` output into an `AgyQuotaSnapshotInput` suitable for
 * `POST /telemetry/agy/quota`. Supports `groups[].buckets[]`, `buckets[]`, `windows[]`,
 * and top-level `five_hour`/`seven_day`/`weekly` shapes.
 */
export function parseAgyUsageQuotaJson(
  raw: unknown,
  defaults: { identity: string; observedAt?: string },
): AgyQuotaSnapshotInput | string {
  if (!isRec(raw)) return "agy usage JSON must be an object";
  const identity = readCleanString(raw.identity, 128) ?? defaults.identity;
  if (!identity) return "identity is required";
  const observedAt = readCleanString(raw.observed_at ?? raw.observedAt, 64) ?? defaults.observedAt;

  // Already in normalized snapshot shape (`windows`, `five_hour`, `seven_day`, `weekly`)
  if (Array.isArray(raw.windows) || raw.five_hour !== undefined || raw.fiveHour !== undefined || raw.seven_day !== undefined || raw.sevenDay !== undefined || raw.weekly !== undefined) {
    return {
      identity,
      ...(observedAt ? { observed_at: observedAt } : {}),
      ...(Array.isArray(raw.windows) ? { windows: raw.windows as AgyQuotaWindowInput[] } : {}),
      ...(isRec(raw.five_hour) ? { five_hour: raw.five_hour as AgyQuotaWindowInput } : isRec(raw.fiveHour) ? { five_hour: raw.fiveHour as AgyQuotaWindowInput } : {}),
      ...(isRec(raw.seven_day) ? { seven_day: raw.seven_day as AgyQuotaWindowInput } : isRec(raw.sevenDay) ? { seven_day: raw.sevenDay as AgyQuotaWindowInput } : isRec(raw.weekly) ? { weekly: raw.weekly as AgyQuotaWindowInput } : {}),
    };
  }

  // `agy usage --json` / `retrieveUserQuotaSummary` style: `groups[].buckets[]` or `buckets[]`
  const windows: AgyQuotaWindowInput[] = [];
  const pushBucket = (b: unknown, groupScope?: string): void => {
    if (!isRec(b)) return;
    const label = normalizeWindowLabel(b.window ?? b.label ?? b.bucketId ?? b.id);
    if (!label) return;
    const scopeRaw = typeof b.scope === "string" ? b.scope : typeof b.model === "string" ? b.model : groupScope;
    const model = scopeRaw && /third|3p/i.test(scopeRaw) ? "Third-party" : "Gemini";
    const resetTime = readCleanString(b.resetTime ?? b.reset_time ?? b.resetsAt ?? b.resets_at, 64);
    const entry: AgyQuotaWindowInput = { label, model, ...(resetTime ? { resets_at: resetTime } : {}) };
    if (typeof b.utilization === "number") entry.utilization = b.utilization;
    else if (typeof b.usedPercent === "number") entry.used_percent = b.usedPercent;
    else if (typeof b.used_percent === "number") entry.used_percent = b.used_percent;
    else if (typeof b.remainingPercent === "number") entry.remaining_percent = b.remainingPercent;
    else if (typeof b.remaining_percent === "number") entry.remaining_percent = b.remaining_percent;
    else if (typeof b.remainingFraction === "number") entry.remaining_fraction = b.remainingFraction;
    else if (typeof b.remaining_fraction === "number") entry.remaining_fraction = b.remaining_fraction;
    else return;
    windows.push(entry);
  };

  if (Array.isArray(raw.groups)) {
    for (const g of raw.groups) {
      if (!isRec(g) || !Array.isArray(g.buckets)) continue;
      const scope = typeof g.name === "string" ? g.name : typeof g.scope === "string" ? g.scope : typeof g.id === "string" ? g.id : undefined;
      for (const b of g.buckets) pushBucket(b, scope);
    }
  } else if (Array.isArray(raw.buckets)) {
    for (const b of raw.buckets) pushBucket(b);
  }

  if (windows.length === 0) return "no 5-hour or weekly quota windows found in agy usage JSON";
  return { identity, ...(observedAt ? { observed_at: observedAt } : {}), windows };
}

export interface AgyTelemetryPostResult {
  ok: boolean;
  status: number;
  body?: unknown;
  error?: string;
}

/** Posts usage events to `POST /telemetry/agy/usage` with a bounded timeout. */
export async function postAgyTelemetryUsage(opts: {
  url: string;
  token: string;
  events: AgyUsageEventInput[];
  project?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<AgyTelemetryPostResult> {
  const doFetch = opts.fetch ?? fetch;
  const endpoint = `${opts.url.replace(/\/+$/, "")}${AGY_TELEMETRY_USAGE_PATH}`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${opts.token}`,
  };
  if (opts.project) headers["x-ais-project"] = opts.project;
  const res = await doFetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ events: opts.events }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? AGY_TELEMETRY_DEFAULT_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => undefined);
  return { ok: res.ok, status: res.status, body, ...(!res.ok ? { error: isRec(body) && typeof body.error === "string" ? body.error : `HTTP ${res.status}` } : {}) };
}

/** Posts a quota snapshot to `POST /telemetry/agy/quota` with a bounded timeout. */
export async function postAgyQuotaSnapshot(opts: {
  url: string;
  token: string;
  snapshot: AgyQuotaSnapshotInput;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<AgyTelemetryPostResult> {
  const doFetch = opts.fetch ?? fetch;
  const endpoint = `${opts.url.replace(/\/+$/, "")}${AGY_TELEMETRY_QUOTA_PATH}`;
  const res = await doFetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${opts.token}`,
    },
    body: JSON.stringify(opts.snapshot),
    signal: AbortSignal.timeout(opts.timeoutMs ?? AGY_TELEMETRY_DEFAULT_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => undefined);
  return { ok: res.ok, status: res.status, body, ...(!res.ok ? { error: isRec(body) && typeof body.error === "string" ? body.error : `HTTP ${res.status}` } : {}) };
}
