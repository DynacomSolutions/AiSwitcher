import { BROWSER_ERROR_CODES, BROWSER_TOOLS } from "../browser/protocol.ts";
import { BLOCKED_NON_CLI_REASONS, CLI_GUARDED_OAUTH_PROVIDERS, type BlockedNonCliReason } from "./cli-guard.ts";
import { CONNECT_REFUSAL_LABELS } from "./connect-guard.ts";
import { CONSOLE_JOBS } from "./console-jobs.ts";
import {
  AWS_BEDROCK_MODEL_PRICES,
  CHAT_MODEL_ALIASES,
  CHAT_MODEL_PRICES,
  OPENCODE_GO_MODEL_ALIASES,
  OPENCODE_GO_MODEL_PRICES,
  ROUTE_MODEL_ALIASES,
  ZAI_MODEL_PRICES,
} from "../identities/model-pricing.ts";
import { GATEWAY_PROVIDERS } from "./types.ts";
import { normalizeThoughtLevel, sanitizeMetricModel, splitModelThoughtLevel, type ThoughtLevel } from "./telemetry-labels.ts";

/**
 * Known static priced model labels (pre-sanitized). These are fixed at build time from the
 * vendor price tables, so emitting them never consumes the 64-slot cap reserved for
 * unknown/unpriced served models.
 */
const KNOWN_STATIC_MODELS: ReadonlySet<string> = (() => {
  const out = new Set<string>();
  const add = (raw: string): void => {
    const m = sanitizeMetricModel(raw);
    if (m !== "-" && m !== "other") out.add(m);
  };
  for (const k of Object.keys(CHAT_MODEL_PRICES)) add(k);
  for (const k of Object.keys(CHAT_MODEL_ALIASES)) add(k);
  for (const k of Object.keys(ZAI_MODEL_PRICES)) add(k);
  for (const k of Object.keys(OPENCODE_GO_MODEL_PRICES)) add(k);
  for (const k of Object.keys(OPENCODE_GO_MODEL_ALIASES)) add(k);
  for (const k of Object.keys(AWS_BEDROCK_MODEL_PRICES)) add(k);
  for (const v of Object.values(ROUTE_MODEL_ALIASES)) add(v.claude);
  return out;
})();

/** Fixed label sets of ais_gateway_browser_mcp_requests_total. */
export const MCP_METHOD_LABELS = ["initialize", "ping", "tools/list", "tools/call", "notification", "delete", "get", "other"] as const;
export const MCP_OUTCOME_LABELS = ["ok", "tool_error", "unauthorised", "bad_request", "forbidden", "unavailable", "error"] as const;
/** Fixed label sets of the chat metrics. */
/** Event labels. `other` is the overflow label for unknown values. */
export const CHAT_EVENT_LABELS = ["session_created", "session_closed", "session_resumed", "idle_closed"] as const;
/** Outcome labels. `other` is the overflow label for unknown values. */
export const CHAT_OUTCOME_LABELS = ["ok", "cancelled", "error"] as const;
export const CHAT_ERROR_KINDS = ["pod_start", "attach", "agent_exit", "acp", "timeout", "limit", "rate_limit", "close_binding", "resume_failed", "store", "owner_unreachable", "limit", "other"] as const;
/** Event labels of ais_gateway_favourites_total. `other` is the overflow label. */
export const FAVOURITE_EVENTS = ["socket_list", "socket_set", "http_get", "http_post", "change", "push", "refused", "rate_limited", "error", "pool_migrated"] as const;
/** Fixed label sets of the session ingest metrics (admin-sessions.ts). `other` is the overflow label. */
export const SESSIONS_ROUTES = ["ping", "cursors", "ingest"] as const;
export const SESSIONS_REQUEST_OUTCOMES = ["ok", "bad_request", "too_large", "unavailable", "error"] as const;
export const SESSIONS_RECORD_OUTCOMES = ["committed", "duplicate", "conflict", "invalid", "object_missing"] as const;
export const SESSIONS_ERROR_KINDS = ["store", "auth", "body", "object_check"] as const;
/** Fixed label sets of the session restore metrics (admin-sessions-restore.ts). `other` is the overflow label. */
export const SESSIONS_RESTORE_ROUTES = ["manifest", "part"] as const;
export const SESSIONS_RESTORE_OUTCOMES = ["ok", "unknown", "auth", "bad_request", "error"] as const;
export const SESSIONS_RESTORE_ERROR_KINDS = ["store", "decrypt", "checksum"] as const;
/** Stop/finish reasons that represent a normal completion across providers (matched lower-case). */
export const NORMAL_STOP_REASONS = new Set([
  "stop",
  "end_turn",
  "tool_use",
  "tool_calls",
  "stop_sequence",
  "function_call",
  "completed",
]);

/** True when a provider stop/finish reason is present and is not a normal completion. */
export function isAbnormalStopReason(reason: string | undefined): reason is string {
  if (!reason) return false;
  return !NORMAL_STOP_REASONS.has(reason.toLowerCase());
}

/** Counters the proxy reports. `PrometheusMetrics` is the production implementation. */
export interface GatewayMetrics {
  request(e: {
    app: string;
    provider: string;
    identity: string;
    status: string;
    httpStatus: number;
    /** True when a 2xx response came from a stale cached catalogue rather than a live upstream answer (must not clear refresh alerts). */
    stale?: boolean;
    /** Upstream request duration in milliseconds. Omit for realtime/live websocket turns where HTTP latency does not apply. */
    latencyMs?: number;
    tokens?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    /** The model, for requests, tokens, TTFB and tool metrics. Known priced models are always permitted; unknown served models are bounded to 64 distinct values; missing is `-`, invalid or overflow is `other`. */
    model?: string;
    /** Whether an unknown (unpriced) model on this request may claim a cardinality slot. Rejected pre-upstream calls set `false` so spoofed models cannot exhaust the 64-slot cap. */
    admitModel?: boolean;
    /** Normalized reasoning/thinking level (`low`, `medium`, `high`, `xhigh`, `max`, `auto`, `none`). Derived from Gemini model suffix when omitted. */
    thoughtLevel?: ThoughtLevel | string;
    /** Milliseconds from arrival to the first upstream body byte. */
    ttfbMs?: number;
    /** Tool calls in the answer, and tool errors the request reported back. Counts only: never a tool name. */
    toolCalls?: number;
    toolErrors?: number;
  }): void;
  /** `app` is only given when the app exists (bounded); unknown apps are counted under "-". */
  authFailure(reason: "unknown-app" | "bad-token" | "auth-error", app?: string): void;
  /** A request refused by a policy of the gateway itself. */
  rejection(app: string, reason: "daily_cap" | "model" | "banned_model" | "reserve" | "no_headroom" | "no_identities" | "model_capacity" | "allowance"): void;
  /** An OAuth request blocked because the caller lacked a valid official CLI signature or attempted protocol switching. */
  blockedNonCli?(provider: string, reason: BlockedNonCliReason): void;
  /** `reason` is `quota`, `credential`, `overloaded` or `server_error`. */
  failover(app: string, reason: string): void;
  /** A pool session affinity decision for one request (affinity.ts), by app and provider. `outcome` is `hit` (the pinned member served), `new` (no pin yet), `repin` (another member served, so the pin moved) or `fail_open` (the lookup failed or ran out of time, the normal pick ran). */
  affinity?(app: string, provider: string, outcome: "hit" | "new" | "repin" | "fail_open"): void;
  /** One meta request (a model list, a usage or limit read, a token or profile read, a catalogue read, a refused path): not an agent turn, so it makes no session and no ledger row. `kind` is the route class: `models_list`, `account`, `serve`, `side`, `plain`, `deny` or `other`. */
  metaRequest?(app: string, provider: string, kind: string): void;
  /** A safety check could not run and the request was let through (for example the daily cap while the database is down). */
  failOpen(app: string, reason: "cap_check_failed" | "side_count_failed"): void;
  /** A Gemini 429 from the provider. `kind` is `quota` or `rate`; `model` is a model of the pool list, else "other". */
  geminiRefusal?(app: string, model: string, kind: "quota" | "rate"): void;
  /** Codex model list cache event: `hit`, `stale` (a stale list served), `upstream` (an upstream read) or `upstream_error`. */
  codexModelsCache?(event: "hit" | "stale" | "upstream" | "upstream_error"): void;
  /** The same events for every other provider's model list cache. */
  modelsListCache?(provider: string, event: "hit" | "stale" | "upstream" | "upstream_error"): void;
  /** One browser tool call: `outcome` is "ok" or a browser error code. Tool is from a fixed set. */
  browserCall(tool: string, outcome: string, seconds: number): void;
  /** One request to the browser MCP endpoint. Both labels come from fixed sets (see MCP_METHOD_LABELS and MCP_OUTCOME_LABELS). */
  browserMcpRequest(method: string, outcome: string): void;
  /** A browser pairing completed (token delivered). */
  browserPairing(): void;
  /** A device pairing event (`start`, `approval`, `claim`, `lan_push`, `revocation`, `app_token`). `outcome` comes from DEVICE_PAIR_OUTCOMES; any other value counts as "other". */
  devicePair?(event: DevicePairEvent, outcome: string): void;
  /** A chat session event. Unknown values are counted as "other". */
  chatSession(event: string): void;
  /** A chat turn ended. Unknown values are counted as "other". */
  chatTurn(outcome: string): void;
  /** A chat error. Unknown kinds are counted as "other". */
  chatError(kind: string): void;
  /** Seconds a chat pod took to start. */
  chatPodStart(seconds: number): void;
  /** A starred-model event: a socket or HTTP call, a change that flipped a star, a frame pushed to a panel, or an error. Unknown values are counted as "other". */
  /** `reason` is set for `refused`: `stale` or `cap`. */
  favourite?(event: string, reason?: string): void;
  /** One run report or lease event of a console job (JOB_OUTCOMES). The job name comes from CONSOLE_JOBS. */
  jobRun?(job: string, outcome: string): void;
  /** A console job finished well at this Unix time. */
  jobSuccess?(job: string, unixSeconds: number): void;
  /** A console job route failed on the store (503). */
  consoleJobError?(): void;
  /** One request to a session ingest route. `route` and `outcome` come from fixed sets (SESSIONS_ROUTES, SESSIONS_REQUEST_OUTCOMES). */
  sessionsRequest?(route: string, outcome: string, seconds: number): void;
  /** The result of one file record of an ingest request (SESSIONS_RECORD_OUTCOMES). */
  sessionsRecord?(outcome: string): void;
  /** Parts stored by one ingest request, with their plain and object bytes. */
  sessionsParts?(parts: number, plainBytes: number, objectBytes: number): void;
  /** Seconds from the host modification time of a file to the commit of its new parts. */
  sessionsLag?(seconds: number): void;
  /** An ingest error that is not a refusal of the writer (SESSIONS_ERROR_KINDS). */
  sessionsError?(kind: string): void;
  /** One request to a session restore route (SESSIONS_RESTORE_ROUTES, SESSIONS_RESTORE_OUTCOMES). */
  sessionsRestoreRequest?(route: string, outcome: string, seconds?: number): void;
  /** Plain bytes sent by the restore part route. */
  sessionsRestoreBytes?(bytes: number): void;
  /** A restore failure inside the gateway (SESSIONS_RESTORE_ERROR_KINDS). */
  sessionsRestoreError?(kind: string): void;
  /** An error event inside a response that began with HTTP 200 (stream or body). Labels are bounded by the implementation. */
  streamError?(e: { app: string; provider: string; event: string; errorType?: string | undefined }): void;
  /** An upstream request timed out waiting for response headers or for the next stream chunk. `phase` is `headers` or `idle`. */
  streamTimeout?(e: { provider: string; phase: "headers" | "idle" }): void;
  /** A response that finished with a non-normal stop or finish reason (for example Gemini STOP_REASON_ERROR, MAX_TOKENS, SAFETY). Labels are bounded by the implementation. */
  stopReason?(e: { provider: string; reason: string }): void;
  /** A response whose served model differs from the normalized requested model. Labels are cardinality-bounded via sanitizeMetricModel. */
  modelMismatch?(e: { app: string; provider: string; requested: string; served: string }): void;
  /** What the usage tap found for one model-route request that the upstream answered (HTTP below 400): ok, none, unparseable, overflow or absent (the request never reached the tap). */
  usageTap?(e: { app: string; provider: string; result: string; format?: string }): void;
  /** Requests currently queued for request-body budget. */
  bodyBudgetWaiting?(n: number): void;
  /** Members of a provider's pool with a weekly figure, and how many of them are below `threshold` percent weekly use. No member names. */
  poolHeadroom?(provider: string, threshold: number, withHeadroom: number, withReading: number): void;
  /** Seconds a request waited for body budget (0 when it did not have to wait). */
  bodyBudgetWait?(seconds: number): void;
  /** One reset attempt, written to the reset log. The three labels come from fixed sets (reset-log.ts). */
  resetAttempt?(provider: string, trigger: string, outcome: string): void;
  /** A reset log row that could not be written. The reset itself was not blocked. */
  resetLogWriteFailure?(provider: string): void;
}

export const DEVICE_PAIR_EVENTS = ["start", "approval", "claim", "lan_push", "revocation", "app_token"] as const;
export type DevicePairEvent = (typeof DEVICE_PAIR_EVENTS)[number];
/** Fixed outcome labels of `ais_gateway_device_pair_total`: no free text, no device name, so the series count is small and fixed. */
export const DEVICE_PAIR_OUTCOMES = ["ok", "rate_limited", "bad_request", "not_found", "expired", "sas_mismatch", "conflict", "refused", "unreachable", "revoked", "error"] as const;

export const noopMetrics: GatewayMetrics = {
  request() {},
  authFailure() {},
  rejection() {},
  blockedNonCli() {},
  failover() {},
  failOpen() {},
  browserCall() {},
  browserMcpRequest() {},
  browserPairing() {},
  chatSession() {},
  chatTurn() {},
  chatError() {},
  chatPodStart() {},
  streamTimeout() {},
  modelMismatch() {},
  resetAttempt() {},
  resetLogWriteFailure() {},
};

const BUCKETS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300];

const esc = (v: string): string => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const labels = (l: Record<string, string>): string =>
  Object.keys(l).length === 0 ? "" : `{${Object.entries(l).map(([k, v]) => `${k}="${esc(v)}"`).join(",")}}`;

export class Counter {
  private readonly values = new Map<string, { l: Record<string, string>; n: number }>();
  constructor(readonly name: string, readonly help: string) {}
  inc(l: Record<string, string>, by = 1): void {
    const key = JSON.stringify(l);
    const cur = this.values.get(key);
    if (cur) cur.n += by;
    else this.values.set(key, { l, n: by });
  }
  render(): string[] {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`, ...[...this.values.values()].map((v) => `${this.name}${labels(v.l)} ${v.n}`)];
  }
}

export class Gauge {
  private readonly values = new Map<string, { l: Record<string, string>; n: number }>();
  constructor(readonly name: string, readonly help: string) {}
  set(l: Record<string, string>, n: number): void {
    this.values.set(JSON.stringify(l), { l, n });
  }
  get(l: Record<string, string>): number | undefined {
    return this.values.get(JSON.stringify(l))?.n;
  }
  render(): string[] {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`, ...[...this.values.values()].map((v) => `${this.name}${labels(v.l)} ${v.n}`)];
  }
}

/** Gauge whose whole series set is replaced by one call, so a series that is no longer given disappears. */
class ReplacingGauge extends Gauge {
  private current = new Map<string, { l: Record<string, string>; n: number }>();
  replace(rows: { l: Record<string, string>; n: number }[]): void {
    this.current = new Map(rows.map((r) => [JSON.stringify(r.l), r]));
  }
  override render(): string[] {
    return [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`, ...[...this.current.values()].map((v) => `${this.name}${labels(v.l)} ${v.n}`)];
  }
}

export class Histogram {
  private readonly counts: number[];
  private count = 0;
  private sum = 0;
  constructor(readonly name: string, readonly help: string, private readonly buckets: readonly number[], private readonly fixed: Record<string, string> = {}) {
    this.counts = buckets.map(() => 0);
  }
  observe(v: number): void {
    this.count += 1;
    this.sum += v;
    this.buckets.forEach((b, i) => {
      if (v <= b) this.counts[i] = (this.counts[i] ?? 0) + 1;
    });
  }
  /** `header` false leaves out HELP and TYPE, for the second and later series of one labelled histogram. */
  render(header = true): string[] {
    const l = (le?: string): string => labels(le === undefined ? this.fixed : { ...this.fixed, le });
    return [
      ...(header ? [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`] : []),
      ...this.buckets.map((b, i) => `${this.name}_bucket${l(String(b))} ${this.counts[i]}`),
      `${this.name}_bucket${l("+Inf")} ${this.count}`,
      `${this.name}_sum${l()} ${this.sum}`,
      `${this.name}_count${l()} ${this.count}`,
    ];
  }
}

/** Seconds buckets for the time to first byte: from a warm cache hit to a slow reasoning start. */
const TTFB_BUCKETS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60];
/** Most distinct model names kept as a label. */
const MAX_MODEL_LABELS = 64;

/** Seconds buckets for the ingest lag: from a quick flush to a long backfill. */
const LAG_BUCKETS = [1, 5, 15, 30, 60, 120, 300, 900, 3600, 21600, 86400];

/**
 * Prometheus text exposition. Labels are limited to app, consumer, provider, target, identity,
 * status, reason, kind and outcome, all drawn from configuration or fixed
 * sets; no token, credential, prompt or body content is ever recorded.
 */
export class PrometheusMetrics implements GatewayMetrics {
  private readonly requests = new Counter("ais_gateway_requests_total", "Proxied requests by outcome.");
  private readonly tokens = new Counter("ais_gateway_tokens_total", "Tokens used by proxied requests.");
  private readonly connectRefused = new Counter("ais_gateway_connect_refused_total", "CONNECT requests the proxy refused, by reason (host-not-allowed, private, node, bad-host, agy-allowlist, agy-blocked, no-deny-list, unresolved, other).");
  private readonly toolCalls = new Counter("ais_gateway_tool_calls_total", "Tool calls the model made in answers, by provider and model.");
  private readonly toolErrors = new Counter("ais_gateway_tool_errors_total", "Tool results flagged as errors in requests, by provider and model.");
  private readonly ttfb = new Map<string, { l: Record<string, string>; h: Histogram }>();
  private readonly metricModels = new Set<string>();
  private readonly refreshes = new Counter("ais_gateway_refresh_total", "Login refresh attempts by outcome.");
  private readonly usageReads = new Counter("ais_gateway_usage_reads_total", "Usage readings taken, by provider and source (upstream or the shared database row).");
  private readonly usageSharedErrors = new Counter("ais_gateway_usage_shared_errors_total", "Shared usage reading database calls that failed.");
  private readonly resets = new Counter("ais_gateway_resets_total", "Reset attempts written to the reset log, by provider, trigger and outcome.");
  private readonly resetLogWriteFailures = new Counter("ais_gateway_reset_log_write_failures_total", "Reset log rows that could not be written, by provider. The reset was not blocked.");
  private readonly heartbeatWrites = new Counter("ais_gateway_heartbeat_writes_total", "Gateway ownership heartbeat writes, by outcome.");
  private readonly keepAlives = new Counter("ais_gateway_keepalive_total", "Idle keep-alive refresh passes over managed logins, by outcome.");
  private readonly refreshAttempts = new Counter("ais_gateway_refresh_attempts_total", "Login refresh attempts reaching the refresh guard, per account.");
  private readonly refreshSuccesses = new Counter("ais_gateway_refresh_successes_total", "Login refreshes that renewed or adopted a fresh grant, per account.");
  private readonly refreshFailures = new Counter("ais_gateway_refresh_failures_total", "Login refreshes that failed or were refused, per account.");
  private readonly refreshDegraded = new Counter("ais_gateway_refresh_guard_degraded_total", "Refreshes run without the guard (database unavailable), under the file lock and compare-and-swap only, per account.");
  private readonly refreshLockWaits = new Counter("ais_gateway_refresh_lock_waits_total", "Refreshes that had to wait for another holder's account lock, per account.");
  private readonly refreshLockWaitSeconds = new Counter("ais_gateway_refresh_lock_wait_seconds_total", "Seconds spent waiting for account refresh locks, per account.");
  private readonly deadGrants = new Counter("ais_gateway_refresh_dead_grant_total", "Refresh answers that proved the login dead (the token endpoint sent a dead-grant code), per account and OAuth code.");
  private readonly lastSuccess = new Gauge("ais_gateway_refresh_last_success_timestamp_seconds", "Unix time of the newest successful refresh of the login, seeded from the shared journal at start.");
  private readonly loginExpiry = new Gauge("ais_gateway_login_expiry_timestamp_seconds", "Unix time the stored login's access token expires.");
  private readonly loginLifetime = new Gauge("ais_gateway_login_lifetime_seconds", "Access-token lifetime of the stored login (expiry minus mint time, or the provider default when the mint time is unknown).");
  private readonly attemptOutcomes = new Counter("ais_gateway_refresh_attempt_outcome_total", "Finished refresh attempts, by provider and outcome (also refusals before the claim) (refreshed, dead, interrupted, failed, lost, refused-dead, refused-ambiguous, refused-rotated-out, aborted-by-shutdown, retryable).");
  private readonly refusedRetries = new Counter("ais_gateway_refresh_retry_refused_total", "Refresh tokens the gateway did not send again, by provider and reason (dead, rotated-out, ambiguous, shutdown).");
  private readonly attemptWriteFailures = new Counter("ais_gateway_refresh_attempt_write_failures_total", "Writes of a gateway_refresh_attempts row that failed (the refresh itself was not held up).");
  private readonly refreshDurations = new Map<string, Histogram>();
  private readonly loginAtRiskGauge = new Gauge("ais_gateway_login_at_risk", "1 while an earlier refresh of the stored login has an unknown outcome (the token is never sent again, a new login is needed), else 0.");
  private readonly loginRevokedGauge = new Gauge("ais_gateway_login_revoked", "1 while the stored login is diagnosed dead (only a new login helps), else 0.");
  /** App hierarchy for dashboard joins. Labels app (the key), consumer (the app group), provider and target (`pool` or `pin`; never the pinned identity). */
  private readonly appInfo = new ReplacingGauge("ais_gateway_app_info", "Active gateway apps (keys) with their consumer, provider and target kind (pool or pin). Always 1. Every replica exports every app: join with * on(app) group_left(consumer) group by (app, consumer) (ais_gateway_app_info).");
  private readonly poolHeadroomGauge = new Gauge("ais_gateway_pool_members_with_headroom", "Pool members whose weekly use is below the threshold percent, by provider. Members without a reading are not counted.");
  private readonly poolReadingsGauge = new Gauge("ais_gateway_pool_members_with_reading", "Pool members with a weekly usage reading, by provider.");
  private readonly rejections = new Counter("ais_gateway_rejections_total", "Requests rejected before reaching a provider.");
  private readonly blockedNonCliCounter = new Counter("ais_gateway_blocked_non_cli_total", "OAuth requests blocked because the caller did not present a valid official CLI client signature or attempted protocol switching, by provider and reason.");
  private readonly failovers = new Counter("ais_gateway_failovers_total", "Requests retried on another pool member.");
  private readonly affinities = new Counter("ais_gateway_pool_affinity_total", "Pool session affinity decisions by app, provider and outcome: hit (the pinned member served), new (no pin yet), repin (another member served, so the pin moved) and fail_open (the lookup failed or ran out of time).");
  private readonly metaRequests = new Counter("ais_gateway_meta_requests_total", "Meta requests (model lists, usage and limit reads, token and profile reads, catalogue) by app, provider and kind. They are not agent turns: no session, no ledger row.");
  private readonly failOpens = new Counter("ais_gateway_fail_open_total", "Safety checks skipped so the request could proceed.");
  private readonly geminiRefusals = new Counter("ais_gateway_gemini_refusals_total", "Gemini 429 answers from the provider, by app, requested model and kind (quota or rate).");
  private readonly listModels = new Counter("ais_gateway_models_list_cache_total", "Model list cache events of the providers other than Codex: hit, stale (a stale list served), upstream and upstream_error.");
  private readonly codexModels = new Counter("ais_gateway_codex_models_cache_total", "Codex model list cache events: hit, stale (a stale list served), upstream (one read of the account) and upstream_error.");
  private readonly unreadable = new Counter("ais_gateway_credential_unreadable_total", "Credential reads that failed at warm-up, per app identity.");
  private readonly streamErrors = new Counter("ais_gateway_stream_errors_total", "Error events inside a response that began with HTTP 200, by app, provider, event and error type.");
  private readonly streamErrorTypes = new Set<string>();
  private readonly streamTimeouts = new Counter("ais_gateway_stream_timeouts_total", "Upstream requests that timed out waiting for response headers or for the next stream chunk, by provider and phase (headers or idle).");
  private readonly stopReasons = new Counter("ais_gateway_stop_reasons_total", "Responses that ended with a non-normal stop or finish reason, by provider and bounded reason.");
  private readonly stopReasonLabels = new Set<string>();
  private readonly modelMismatches = new Counter("ais_gateway_model_mismatch_total", "Served responses whose normalized served model differed from the requested model, by app, provider, requested and served.");
  private readonly usageTaps = new Counter("ais_gateway_usage_tap_total", "Usage tap outcome of model-route requests that the upstream answered, by app, provider, result and format (json, sse, other or -). A rise of none, unparseable, overflow or absent on a served request means tokens are not recorded. aborted is a cut answer, not a miss.");
  private readonly browserCalls = new Counter("ais_gateway_browser_calls_total", "Browser tool calls by tool and outcome.");
  private readonly browserMcpRequests = new Counter("ais_gateway_browser_mcp_requests_total", "Browser MCP endpoint requests by JSON-RPC method and outcome.");
  private readonly devicePairs = new Counter("ais_gateway_device_pair_total", "Device pairing events by event (start, approval, claim, lan_push, revocation, app_token) and outcome.");
  private readonly browserPairings = new Counter("ais_gateway_browser_pairings_total", "Browser pairings completed.");
  private readonly chatSessions = new Counter("ais_gateway_chat_sessions_total", "Chat session events by event.");
  private readonly chatTurns = new Counter("ais_gateway_chat_turns_total", "Chat turns by outcome.");
  private readonly chatErrors = new Counter("ais_gateway_chat_errors_total", "Chat errors by kind.");
  private readonly jobRuns = new Counter("ais_gateway_job_runs_total", "Console job run reports by job and outcome (ok, error, timeout, skipped, degraded, lost).");
  private readonly jobLastSuccess = new Gauge("ais_gateway_job_last_success_timestamp_seconds", "Unix time a console job last reported success.");
  private readonly consoleJobErrors = new Counter("ais_gateway_console_job_errors_total", "Console job routes that failed on the store (503).");
  private readonly favourites = new Counter("ais_gateway_favourites_total", "Starred-model events by event.");
  private readonly sessionsRequests = new Counter("ais_sessions_ingest_requests_total", "Session ingest requests by route and outcome.");
  private readonly sessionsRecords = new Counter("ais_sessions_ingest_total", "Session file records by outcome (committed, duplicate, conflict, invalid, object_missing).");
  private readonly sessionsPartsTotal = new Counter("ais_sessions_ingest_parts_total", "Session parts stored.");
  private readonly sessionsBytes = new Counter("ais_sessions_ingest_bytes_total", "Bytes of stored session parts, by kind (plain or object).");
  private readonly sessionsErrors = new Counter("ais_sessions_ingest_errors_total", "Session ingest errors by kind (store, auth, body, object_check).");
  private readonly sessionsRestoreRequests = new Counter("ais_sessions_restore_requests_total", "Session restore requests by route and outcome.");
  private readonly sessionsRestoreBytesTotal = new Counter("ais_sessions_restore_bytes_total", "Plain bytes sent by the session restore part route.");
  private readonly sessionsRestoreErrors = new Counter("ais_sessions_restore_errors_total", "Session restore errors by kind (store, decrypt, checksum).");
  private readonly sessionsRestoreSeconds = new Histogram("ais_sessions_restore_seconds", "Time to answer a session restore request.", BUCKETS);
  private readonly sessionsSeconds = new Histogram("ais_sessions_ingest_seconds", "Time to answer a session ingest request.", BUCKETS);
  private readonly sessionsLagSeconds = new Histogram("ais_sessions_ingest_lag_seconds", "Seconds from the host modification time of a session file to the commit of its new parts.", LAG_BUCKETS);
  private readonly podBucketCounts = BUCKETS.map(() => 0);
  private podCount = 0;
  private podSum = 0;
  /** Set once the chat broker exists. */
  chatGauges: { active(): number } = { active: () => 0 };
  private readonly callBucketCounts = BUCKETS.map(() => 0);
  private callCount = 0;
  private callSum = 0;
  /** Set once the relay hub exists. */
  browserGauges: { connected(): number; sessions(): number } = { connected: () => 0, sessions: () => 0 };
  /** 1 while this replica's app-change notice subscription is up. Set in serve.ts. */
  appNoticesUp: () => number = () => 0;
  /** Readiness and usage warm-up state, set in serve.ts. */
  readiness: () => { ready: boolean; state: string } = () => ({ ready: false, state: "cold" });
  /** The CONNECT proxy listener, set in serve.ts. `configured` false means this replica runs no CONNECT proxy. */
  connectProxy: () => { configured: boolean; up: boolean; downSeconds: number; failures: number } = () => ({ configured: false, up: false, downSeconds: 0, failures: 0 });
  usageWarmup: () => { seconds: number; timeouts: number; cold: number } = () => ({ seconds: 0, timeouts: 0, cold: 0 });
  /** Extra text sections of other components (the session enrichment). Each returns finished exposition lines. */
  readonly sections: Array<() => string[]> = [];
  private publicHostCount = 0;
  private budgetWaiting = 0;
  private readonly budgetBucketCounts = BUCKETS.map(() => 0);
  private budgetCount = 0;
  private budgetSum = 0;
  private readonly bucketCounts = BUCKETS.map(() => 0);
  private durationCount = 0;
  private durationSum = 0;

  constructor(private readonly gauges: {
    ledgerDepth(): number;
    ledgerDropped(): number;
    ledgerSpooled?(): number;
    ledgerReplayed?(): number;
    ledgerSpooledDepth?(): number;
    ledgerQuarantined?(): number;
    otelDropped?(): number;
    otelQueueDepth?(): number;
  }) {
    // A zero sample, so the series exists (and its first real increase is visible to rate()) before any stream fails.
    this.streamErrors.inc({ app: "-", provider: "-", event: "none", error_type: "none" }, 0);
    this.streamTimeouts.inc({ provider: "-", phase: "headers" }, 0);
    this.streamTimeouts.inc({ provider: "-", phase: "idle" }, 0);
    this.stopReasons.inc({ provider: "-", reason: "none" }, 0);
    this.modelMismatches.inc({ app: "-", provider: "-", requested: "-", served: "-" }, 0);
    this.usageTaps.inc({ app: "-", provider: "-", result: "ok", format: "-" }, 0);
    for (const provider of CLI_GUARDED_OAUTH_PROVIDERS) {
      for (const reason of BLOCKED_NON_CLI_REASONS) this.blockedNonCliCounter.inc({ provider, reason }, 0);
    }
  }

  request(e: Parameters<GatewayMetrics["request"]>[0]): void {
    const admit = e.admitModel ?? (e.status === "ok");
    const model = this.modelLabel(e.model, admit);
    const thoughtLevel: ThoughtLevel =
      e.thoughtLevel !== undefined
        ? normalizeThoughtLevel(e.thoughtLevel)
        : (splitModelThoughtLevel(e.model).thoughtLevel ?? "none");
    const base = { app: e.app, provider: e.provider, identity: e.identity };
    this.requests.inc({ ...base, status: e.status, model, thought_level: thoughtLevel });
    if (e.tokens) {
      this.tokens.inc({ ...base, kind: "input", model, thought_level: thoughtLevel }, e.tokens.inputTokens);
      this.tokens.inc({ ...base, kind: "output", model, thought_level: thoughtLevel }, e.tokens.outputTokens);
      this.tokens.inc({ ...base, kind: "cache_read", model, thought_level: thoughtLevel }, e.tokens.cacheReadTokens);
      this.tokens.inc({ ...base, kind: "cache_write", model, thought_level: thoughtLevel }, e.tokens.cacheWriteTokens);
    }
    this.requestMeta(e, model);
    if (e.latencyMs !== undefined) {
      const s = e.latencyMs / 1000;
      this.durationCount += 1;
      this.durationSum += s;
      BUCKETS.forEach((b, i) => {
        if (s <= b) this.bucketCounts[i] = (this.bucketCounts[i] ?? 0) + 1;
      });
    }
  }

  /** TTFB, tool calls and tool errors, labelled by provider and model only (no session, app, identity or tool name). */
  private requestMeta(e: Parameters<GatewayMetrics["request"]>[0], model: string): void {
    if (e.ttfbMs === undefined && !e.toolCalls && !e.toolErrors) return;
    const l = { provider: e.provider, model };
    if (e.toolCalls) this.toolCalls.inc(l, e.toolCalls);
    if (e.toolErrors) this.toolErrors.inc(l, e.toolErrors);
    if (e.ttfbMs !== undefined) {
      const key = JSON.stringify(l);
      let cur = this.ttfb.get(key);
      if (!cur) {
        cur = { l, h: new Histogram("ais_gateway_ttfb_seconds", "Time from request arrival to the first upstream body byte.", TTFB_BUCKETS, l) };
        this.ttfb.set(key, cur);
      }
      cur.h.observe(e.ttfbMs / 1000);
    }
  }

  private renderTtfb(): string[] {
    const out = ["# HELP ais_gateway_ttfb_seconds Time from request arrival to the first upstream body byte.", "# TYPE ais_gateway_ttfb_seconds histogram"];
    for (const { h } of this.ttfb.values()) out.push(...h.render(false));
    return out;
  }

  /**
   * A model name as a label: missing is `-`, invalid collapses to `other`, static priced models are
   * always allowed without consuming slots, and unknown served models are capped at 64 distinct values.
   * Rejected/unadmitted unknown models collapse to `other` without consuming a slot.
   */
  private modelLabel(model: string | undefined, admit: boolean): string {
    const m = sanitizeMetricModel(model);
    if (m === "-" || m === "other") return m;
    if (KNOWN_STATIC_MODELS.has(m) || this.metricModels.has(m)) return m;
    if (!admit) return "other";
    if (this.metricModels.size >= MAX_MODEL_LABELS) return "other";
    this.metricModels.add(m);
    return m;
  }

  authFailure(reason: "unknown-app" | "bad-token" | "auth-error", app?: string): void {
    this.rejections.inc({ app: app ?? "-", reason });
  }

  rejection(app: string, reason: "daily_cap" | "model" | "banned_model" | "reserve" | "no_headroom" | "no_identities" | "model_capacity" | "allowance"): void {
    this.rejections.inc({ app, reason });
  }

  blockedNonCli(provider: string, reason: BlockedNonCliReason): void {
    const safeProvider = (GATEWAY_PROVIDERS as readonly string[]).includes(provider) ? provider : "other";
    const safeReason = (BLOCKED_NON_CLI_REASONS as readonly string[]).includes(reason) ? reason : "non_cli_user_agent";
    this.blockedNonCliCounter.inc({ provider: safeProvider, reason: safeReason });
  }

  failover(app: string, reason: string): void {
    this.failovers.inc({ app, reason });
  }

  failOpen(app: string, reason: "cap_check_failed" | "side_count_failed"): void {
    this.failOpens.inc({ app, reason });
  }

  metaRequest(app: string, provider: string, kind: string): void {
    this.metaRequests.inc({ app, provider, kind });
  }

  affinity(app: string, provider: string, outcome: "hit" | "new" | "repin" | "fail_open"): void {
    this.affinities.inc({ app, provider, outcome });
  }

  geminiRefusal(app: string, model: string, kind: "quota" | "rate"): void {
    this.geminiRefusals.inc({ app, model, kind });
  }


  codexModelsCache(event: "hit" | "stale" | "upstream" | "upstream_error"): void {
    this.codexModels.inc({ event });
  }
  modelsListCache(provider: string, event: "hit" | "stale" | "upstream" | "upstream_error"): void {
    this.listModels.inc({ provider, event });
  }
  /** One refused CONNECT. `reason` is a CONNECT_REFUSAL_LABELS value; anything else counts as "other". */
  connectRefusal(reason: string): void {
    this.connectRefused.inc({ reason: (CONNECT_REFUSAL_LABELS as readonly string[]).includes(reason) ? reason : "other" });
  }
  /** `event` and `errorType` come from the provider; both are cut to a safe label, and past 40 distinct error types the rest count as "other". */
  streamError(e: { app: string; provider: string; event: string; errorType?: string | undefined }): void {
    const safe = (v: string | undefined, fallback: string): string => (v && /^[A-Za-z0-9_.-]{1,40}$/.test(v) ? v.toLowerCase() : fallback);
    const event = safe(e.event, "other");
    let errorType = safe(e.errorType, e.errorType ? "other" : "none");
    if (!this.streamErrorTypes.has(errorType)) {
      if (this.streamErrorTypes.size >= 40) errorType = "other";
      else this.streamErrorTypes.add(errorType);
    }
    this.streamErrors.inc({ app: e.app, provider: e.provider, event, error_type: errorType });
  }
  /** Upstream response-headers or mid-stream chunk idle timeout, by provider and phase (`headers` or `idle`). */
  streamTimeout(e: { provider: string; phase: "headers" | "idle" }): void {
    const provider = /^[A-Za-z0-9_.-]{1,40}$/.test(e.provider) ? e.provider.toLowerCase() : "other";
    const phase = e.phase === "headers" || e.phase === "idle" ? e.phase : "other";
    this.streamTimeouts.inc({ provider, phase });
  }
  /** `provider` and `reason` are cut to a safe label, and past 40 distinct reasons the rest count as "other". */
  stopReason(e: { provider: string; reason: string }): void {
    const safe = (v: string | undefined, fallback: string): string => (v && /^[A-Za-z0-9_.-]{1,40}$/.test(v) ? v.toLowerCase() : fallback);
    const provider = safe(e.provider, "other");
    let reason = safe(e.reason, "other");
    if (!this.stopReasonLabels.has(reason)) {
      if (this.stopReasonLabels.size >= 40) reason = "other";
      else this.stopReasonLabels.add(reason);
    }
    this.stopReasons.inc({ provider, reason });
  }
  /** Requested vs served model mismatch, bounded through `modelLabel` (cardinality-safe `sanitizeMetricModel` + 64-slot cap). */
  modelMismatch(e: { app: string; provider: string; requested: string; served: string }): void {
    const provider = (GATEWAY_PROVIDERS as readonly string[]).includes(e.provider) ? e.provider : "other";
    const requested = this.modelLabel(e.requested, true);
    const served = this.modelLabel(e.served, true);
    this.modelMismatches.inc({ app: e.app, provider, requested, served });
  }

  browserCall(tool: string, outcome: string, seconds: number): void {
    // Labels come from fixed sets only, whatever the caller passed.
    const t = (BROWSER_TOOLS as readonly string[]).includes(tool) || tool === "sweep_end" || tool === "thread_end" ? tool : "unknown";
    const o = outcome === "ok" || (BROWSER_ERROR_CODES as readonly string[]).includes(outcome) ? outcome : "internal";
    this.browserCalls.inc({ tool: t, outcome: o });
    this.callCount += 1;
    this.callSum += seconds;
    BUCKETS.forEach((b, i) => {
      if (seconds <= b) this.callBucketCounts[i] = (this.callBucketCounts[i] ?? 0) + 1;
    });
  }

  chatSession(event: string): void {
    this.chatSessions.inc({ event: (CHAT_EVENT_LABELS as readonly string[]).includes(event) ? event : "other" });
  }

  chatTurn(outcome: string): void {
    this.chatTurns.inc({ outcome: (CHAT_OUTCOME_LABELS as readonly string[]).includes(outcome) ? outcome : "other" });
  }

  chatError(kind: string): void {
    this.chatErrors.inc({ kind: (CHAT_ERROR_KINDS as readonly string[]).includes(kind) ? kind : "other" });
  }

  favourite(event: string, reason?: string): void {
    const e = (FAVOURITE_EVENTS as readonly string[]).includes(event) ? event : "other";
    this.favourites.inc(e === "refused" ? { event: e, reason: reason === "stale" || reason === "cap" ? reason : "other" } : { event: e });
  }

  jobRun(job: string, outcome: string): void {
    this.jobRuns.inc({ job: (CONSOLE_JOBS as readonly string[]).includes(job) ? job : "other", outcome: ["ok", "error", "timeout", "skipped", "degraded", "lost"].includes(outcome) ? outcome : "other" });
  }

  jobSuccess(job: string, unixSeconds: number): void {
    if ((CONSOLE_JOBS as readonly string[]).includes(job)) this.jobLastSuccess.set({ job }, unixSeconds);
  }

  consoleJobError(): void {
    this.consoleJobErrors.inc({});
  }

  sessionsRequest(route: string, outcome: string, seconds: number): void {
    this.sessionsRequests.inc({
      route: (SESSIONS_ROUTES as readonly string[]).includes(route) ? route : "other",
      outcome: (SESSIONS_REQUEST_OUTCOMES as readonly string[]).includes(outcome) ? outcome : "other",
    });
    this.sessionsSeconds.observe(seconds);
  }

  sessionsRecord(outcome: string): void {
    this.sessionsRecords.inc({ outcome: (SESSIONS_RECORD_OUTCOMES as readonly string[]).includes(outcome) ? outcome : "other" });
  }

  sessionsParts(parts: number, plainBytes: number, objectBytes: number): void {
    this.sessionsPartsTotal.inc({}, parts);
    this.sessionsBytes.inc({ kind: "plain" }, plainBytes);
    this.sessionsBytes.inc({ kind: "object" }, objectBytes);
  }

  sessionsLag(seconds: number): void {
    this.sessionsLagSeconds.observe(Math.max(0, seconds));
  }

  sessionsError(kind: string): void {
    this.sessionsErrors.inc({ kind: (SESSIONS_ERROR_KINDS as readonly string[]).includes(kind) ? kind : "other" });
  }

  sessionsRestoreRequest(route: string, outcome: string, seconds?: number): void {
    this.sessionsRestoreRequests.inc({
      route: (SESSIONS_RESTORE_ROUTES as readonly string[]).includes(route) ? route : "other",
      outcome: (SESSIONS_RESTORE_OUTCOMES as readonly string[]).includes(outcome) ? outcome : "other",
    });
    if (seconds !== undefined) this.sessionsRestoreSeconds.observe(seconds);
  }

  sessionsRestoreBytes(bytes: number): void {
    this.sessionsRestoreBytesTotal.inc({}, bytes);
  }

  sessionsRestoreError(kind: string): void {
    this.sessionsRestoreErrors.inc({ kind: (SESSIONS_RESTORE_ERROR_KINDS as readonly string[]).includes(kind) ? kind : "other" });
  }

  chatPodStart(seconds: number): void {
    this.podCount += 1;
    this.podSum += seconds;
    BUCKETS.forEach((b, i) => {
      if (seconds <= b) this.podBucketCounts[i] = (this.podBucketCounts[i] ?? 0) + 1;
    });
  }

  bodyBudgetWaiting(n: number): void {
    this.budgetWaiting = n;
  }

  poolHeadroom(provider: string, threshold: number, withHeadroom: number, withReading: number): void {
    this.poolHeadroomGauge.set({ provider, threshold: String(threshold / 100) }, withHeadroom);
    this.poolReadingsGauge.set({ provider }, withReading);
  }

  bodyBudgetWait(seconds: number): void {
    this.budgetCount += 1;
    this.budgetSum += seconds;
    BUCKETS.forEach((b, i) => {
      if (seconds <= b) this.budgetBucketCounts[i] = (this.budgetBucketCounts[i] ?? 0) + 1;
    });
  }

  browserMcpRequest(method: string, outcome: string): void {
    const m = (MCP_METHOD_LABELS as readonly string[]).includes(method) ? method : "other";
    const o = (MCP_OUTCOME_LABELS as readonly string[]).includes(outcome) ? outcome : "error";
    this.browserMcpRequests.inc({ method: m, outcome: o });
  }
  browserPairing(): void {
    this.browserPairings.inc({});
  }
  devicePair(event: DevicePairEvent, outcome: string): void {
    const e = (DEVICE_PAIR_EVENTS as readonly string[]).includes(event) ? event : "other";
    const o = (DEVICE_PAIR_OUTCOMES as readonly string[]).includes(outcome) ? outcome : "other";
    this.devicePairs.inc({ event: e, outcome: o });
  }

  credentialUnreadable(app: string, provider: string, identity: string): void {
    this.unreadable.inc({ app, provider, identity });
  }

  publicHostsConfigured(n: number): void {
    this.publicHostCount = n;
  }

  usageRead(provider: string, source: "upstream" | "shared"): void {
    this.usageReads.inc({ provider, source });
  }

  usageSharedError(): void {
    this.usageSharedErrors.inc({});
  }

  resetAttempt(provider: string, trigger: string, outcome: string): void {
    this.resets.inc({ provider, trigger, outcome });
  }

  resetLogWriteFailure(provider: string): void {
    this.resetLogWriteFailures.inc({ provider });
  }

  heartbeatWrite(outcome: string): void {
    this.heartbeatWrites.inc({ outcome });
  }

  keepAlive(provider: string, outcome: string): void {
    this.keepAlives.inc({ provider, outcome });
  }

  refresh(provider: string, outcome: string): void {
    this.refreshes.inc({ provider, outcome });
  }

  /** A dead-grant answer was seen for this login (once per answer actually sent to the token endpoint). */
  deadGrant(provider: string, identity: string, code: string): void {
    this.deadGrants.inc({ provider, identity, code });
  }

  /** Keeps the newest value: a replica that restarts reports the cluster-wide last success, never an older one. */
  refreshSucceededAt(provider: string, identity: string, epochSeconds: number): void {
    const l = { provider, identity };
    const have = this.lastSuccess.get(l);
    if (have === undefined || epochSeconds > have) this.lastSuccess.set(l, epochSeconds);
  }

  /** One finished refresh attempt: its outcome counts in `ais_gateway_refresh_attempt_outcome_total` and its claim-to-outcome time in the histogram. */
  refreshAttempt(provider: string, outcome: string, seconds: number): void {
    this.attemptOutcomes.inc({ provider, outcome });
    let h = this.refreshDurations.get(provider);
    if (!h) {
      h = new Histogram("ais_gateway_refresh_duration_seconds", "Seconds from the journal claim to the outcome of one refresh attempt, per provider.", [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60], { provider });
      this.refreshDurations.set(provider, h);
    }
    h.observe(seconds);
  }

  refreshRefused(provider: string, reason: string): void {
    this.refusedRetries.inc({ provider, reason });
  }

  attemptWriteFailed(): void {
    this.attemptWriteFailures.inc({});
  }

  /** Marks a login at risk (an earlier refresh of its token has an unknown outcome) or clears it. */
  loginAtRisk(provider: string, identity: string, atRisk: boolean): void {
    this.loginAtRiskGauge.set({ provider, identity }, atRisk ? 1 : 0);
  }

  loginState(provider: string, identity: string, state: { expiresAtSeconds?: number; lifetimeSeconds?: number; revoked?: boolean }): void {
    const l = { provider, identity };
    if (state.expiresAtSeconds !== undefined) this.loginExpiry.set(l, state.expiresAtSeconds);
    if (state.lifetimeSeconds !== undefined) this.loginLifetime.set(l, state.lifetimeSeconds);
    if (state.revoked !== undefined) this.loginRevokedGauge.set(l, state.revoked ? 1 : 0);
  }

  refreshGuard(event: "attempt" | "success" | "failure" | "lock_wait" | "degraded", provider: string, identity: string, seconds = 0): void {
    const l = { provider, identity };
    if (event === "attempt") this.refreshAttempts.inc(l);
    else if (event === "success") this.refreshSuccesses.inc(l);
    else if (event === "failure") this.refreshFailures.inc(l);
    else if (event === "degraded") this.refreshDegraded.inc(l);
    else {
      this.refreshLockWaits.inc(l);
      this.refreshLockWaitSeconds.inc(l, seconds);
    }
  }

  /** Replaces the app info series with the given apps. Only active apps count, so a revoked or removed app drops its series. */
  setApps(apps: { name: string; consumer: string; provider: string; state: string; target: { kind: string } }[]): void {
    this.appInfo.replace(
      apps
        .filter((a) => a.state === "active")
        .map((a) => ({ l: { app: a.name, consumer: a.consumer, provider: a.provider, target: a.target.kind === "pool" ? "pool" : "pin" }, n: 1 })),
    );
  }

  usageTap(e: { app: string; provider: string; result: string; format?: string }): void {
    const result = ["ok", "none", "unparseable", "overflow", "aborted", "absent"].includes(e.result) ? e.result : "absent";
    const format = (result === "none" || result === "unparseable") && e.format && ["json", "sse", "other"].includes(e.format) ? e.format : "-";
    this.usageTaps.inc({ app: e.app, provider: e.provider, result, format });
  }

  render(): string {
    const out: string[] = [];
    for (const c of [this.requests, this.tokens, this.refreshes, this.keepAlives, this.usageReads, this.usageSharedErrors, this.resets, this.resetLogWriteFailures, this.heartbeatWrites, this.refreshAttempts, this.refreshSuccesses, this.refreshFailures, this.refreshDegraded, this.refreshLockWaits, this.refreshLockWaitSeconds, this.deadGrants, this.attemptOutcomes, this.refusedRetries, this.attemptWriteFailures, this.rejections, this.blockedNonCliCounter, this.failovers, this.failOpens, this.metaRequests, this.affinities, this.geminiRefusals, this.codexModels, this.listModels, this.streamErrors, this.streamTimeouts, this.stopReasons, this.modelMismatches, this.usageTaps, this.unreadable, this.browserCalls, this.browserMcpRequests, this.browserPairings, this.devicePairs, this.chatSessions, this.chatTurns, this.chatErrors, this.favourites, this.jobRuns, this.consoleJobErrors, this.sessionsRequests, this.sessionsRecords, this.sessionsPartsTotal, this.sessionsBytes, this.sessionsErrors, this.sessionsRestoreRequests, this.sessionsRestoreBytesTotal, this.sessionsRestoreErrors, this.toolCalls, this.toolErrors]) out.push(...c.render());
    out.push(...this.renderTtfb());
    [...this.refreshDurations.values()].forEach((h, i) => out.push(...h.render(i === 0)));
    out.push(...this.sessionsSeconds.render(), ...this.sessionsLagSeconds.render(), ...this.sessionsRestoreSeconds.render());
    for (const g of [this.lastSuccess, this.loginExpiry, this.loginLifetime, this.loginRevokedGauge, this.loginAtRiskGauge, this.poolHeadroomGauge, this.poolReadingsGauge, this.jobLastSuccess, this.appInfo]) out.push(...g.render());
    out.push("# HELP ais_gateway_upstream_seconds Time from request to completion of the response.", "# TYPE ais_gateway_upstream_seconds histogram");
    BUCKETS.forEach((b, i) => out.push(`ais_gateway_upstream_seconds_bucket{le="${b}"} ${this.bucketCounts[i]}`));
    out.push(`ais_gateway_upstream_seconds_bucket{le="+Inf"} ${this.durationCount}`, `ais_gateway_upstream_seconds_sum ${this.durationSum}`, `ais_gateway_upstream_seconds_count ${this.durationCount}`);
    out.push("# HELP ais_gateway_browser_call_seconds Browser tool call duration.", "# TYPE ais_gateway_browser_call_seconds histogram");
    BUCKETS.forEach((b, i) => out.push(`ais_gateway_browser_call_seconds_bucket{le="${b}"} ${this.callBucketCounts[i]}`));
    out.push(`ais_gateway_browser_call_seconds_bucket{le="+Inf"} ${this.callCount}`, `ais_gateway_browser_call_seconds_sum ${this.callSum}`, `ais_gateway_browser_call_seconds_count ${this.callCount}`);
    out.push("# HELP ais_gateway_chat_pod_start_seconds Time a chat pod took to start.", "# TYPE ais_gateway_chat_pod_start_seconds histogram");
    BUCKETS.forEach((b, i) => out.push(`ais_gateway_chat_pod_start_seconds_bucket{le="${b}"} ${this.podBucketCounts[i]}`));
    out.push(`ais_gateway_chat_pod_start_seconds_bucket{le="+Inf"} ${this.podCount}`, `ais_gateway_chat_pod_start_seconds_sum ${this.podSum}`, `ais_gateway_chat_pod_start_seconds_count ${this.podCount}`);
    out.push("# HELP ais_gateway_chats_active Chat sessions active now.", "# TYPE ais_gateway_chats_active gauge", `ais_gateway_chats_active ${this.chatGauges.active()}`);
    out.push("# HELP ais_gateway_body_budget_waiting Requests queued for request-body memory budget.", "# TYPE ais_gateway_body_budget_waiting gauge", `ais_gateway_body_budget_waiting ${this.budgetWaiting}`);
    out.push("# HELP ais_gateway_body_budget_wait_seconds Time requests waited for request-body memory budget.", "# TYPE ais_gateway_body_budget_wait_seconds histogram");
    BUCKETS.forEach((b, i) => out.push(`ais_gateway_body_budget_wait_seconds_bucket{le="${b}"} ${this.budgetBucketCounts[i]}`));
    out.push(`ais_gateway_body_budget_wait_seconds_bucket{le="+Inf"} ${this.budgetCount}`, `ais_gateway_body_budget_wait_seconds_sum ${this.budgetSum}`, `ais_gateway_body_budget_wait_seconds_count ${this.budgetCount}`);
    out.push("# HELP ais_gateway_browsers_connected Browser extensions connected.", "# TYPE ais_gateway_browsers_connected gauge", `ais_gateway_browsers_connected ${this.browserGauges.connected()}`);
    out.push("# HELP ais_gateway_browser_sessions_active Agent browser sessions active in the last ten minutes.", "# TYPE ais_gateway_browser_sessions_active gauge", `ais_gateway_browser_sessions_active ${this.browserGauges.sessions()}`);
    out.push("# HELP ais_gateway_public_hosts_configured Public host names configured (AIS_GATEWAY_PUBLIC_HOSTS); 0 means operational endpoints answer on every host.", "# TYPE ais_gateway_public_hosts_configured gauge", `ais_gateway_public_hosts_configured ${this.publicHostCount}`);
    out.push("# HELP ais_gateway_app_notices_up 1 while this replica receives app change notices (revokes reach it at once), 0 while it relies on the timed refresh.", "# TYPE ais_gateway_app_notices_up gauge", `ais_gateway_app_notices_up ${this.appNoticesUp()}`);
    const rd = this.readiness();
    out.push("# HELP ais_gateway_ready 1 while /readyz answers 200 (including a listening CONNECT proxy when one is configured), else 0.", "# TYPE ais_gateway_ready gauge", `ais_gateway_ready ${rd.ready ? 1 : 0}`);
    out.push("# HELP ais_gateway_readiness_state 1 for the current readiness state (cold, warm, timeout, draining), 0 for the others.", "# TYPE ais_gateway_readiness_state gauge");
    for (const st of ["cold", "warm", "timeout", "draining"]) out.push(`ais_gateway_readiness_state{state="${st}"} ${rd.state === st ? 1 : 0}`);
    const cp = this.connectProxy();
    // Absent when this replica has no CONNECT proxy configured, so the series never reads as a healthy listener that does not exist.
    if (cp.configured) {
      out.push("# HELP ais_gateway_connect_proxy_up 1 while the CONNECT proxy listens, 0 while it is configured but not listening (absent when not configured).", "# TYPE ais_gateway_connect_proxy_up gauge", `ais_gateway_connect_proxy_up ${cp.up ? 1 : 0}`);
      out.push("# HELP ais_gateway_connect_proxy_down_seconds Seconds the configured CONNECT proxy has not been listening (0 while it listens).", "# TYPE ais_gateway_connect_proxy_down_seconds gauge", `ais_gateway_connect_proxy_down_seconds ${cp.downSeconds}`);
    }
    if (cp.configured) {
      // Every reason is present at 0 from the start, so a rate() or increase() alert sees the series before the first refusal.
      for (const reason of CONNECT_REFUSAL_LABELS) this.connectRefused.inc({ reason }, 0);
      out.push(...this.connectRefused.render());
    }
    out.push("# HELP ais_gateway_connect_proxy_start_failures_total Failed attempts to start the CONNECT proxy listener.", "# TYPE ais_gateway_connect_proxy_start_failures_total counter", `ais_gateway_connect_proxy_start_failures_total ${cp.failures}`);
    const uw = this.usageWarmup();
    out.push("# HELP ais_gateway_usage_warmup_seconds Duration of the usage cache warm-up (0 until it ends).", "# TYPE ais_gateway_usage_warmup_seconds gauge", `ais_gateway_usage_warmup_seconds ${uw.seconds}`);
    out.push("# HELP ais_gateway_usage_warmup_timeouts_total Usage warm-ups that hit the timeout with identities still cold.", "# TYPE ais_gateway_usage_warmup_timeouts_total counter", `ais_gateway_usage_warmup_timeouts_total ${uw.timeouts}`);
    out.push("# HELP ais_gateway_usage_warmup_cold_identities Identities still cold when the warm-up timeout fired (0 otherwise).", "# TYPE ais_gateway_usage_warmup_cold_identities gauge", `ais_gateway_usage_warmup_cold_identities ${uw.cold}`);
    out.push("# HELP ais_gateway_ledger_buffer_depth Usage rows waiting to be written.", "# TYPE ais_gateway_ledger_buffer_depth gauge", `ais_gateway_ledger_buffer_depth ${this.gauges.ledgerDepth()}`);
    out.push("# HELP ais_gateway_ledger_dropped_total Usage rows lost.", "# TYPE ais_gateway_ledger_dropped_total counter", `ais_gateway_ledger_dropped_total ${this.gauges.ledgerDropped()}`);
    if (this.gauges.ledgerSpooled) {
      out.push("# HELP ais_gateway_ledger_spooled_total Usage rows spilled to the durable ledger journal.", "# TYPE ais_gateway_ledger_spooled_total counter", `ais_gateway_ledger_spooled_total ${this.gauges.ledgerSpooled()}`);
    }
    if (this.gauges.ledgerReplayed) {
      out.push("# HELP ais_gateway_ledger_replayed_total Usage rows replayed from the durable ledger journal.", "# TYPE ais_gateway_ledger_replayed_total counter", `ais_gateway_ledger_replayed_total ${this.gauges.ledgerReplayed()}`);
    }
    if (this.gauges.ledgerSpooledDepth) {
      out.push("# HELP ais_gateway_ledger_spooled_depth Usage rows currently waiting in the durable ledger journal.", "# TYPE ais_gateway_ledger_spooled_depth gauge", `ais_gateway_ledger_spooled_depth ${this.gauges.ledgerSpooledDepth()}`);
    }
    if (this.gauges.ledgerQuarantined) {
      out.push("# HELP ais_gateway_ledger_quarantined_total Usage rows quarantined to the rejected ledger journal after DB data errors.", "# TYPE ais_gateway_ledger_quarantined_total counter", `ais_gateway_ledger_quarantined_total ${this.gauges.ledgerQuarantined()}`);
    }
    if (this.gauges.otelDropped) {
      out.push("# HELP ais_gateway_otel_spans_dropped_total OpenTelemetry spans dropped before export.", "# TYPE ais_gateway_otel_spans_dropped_total counter", `ais_gateway_otel_spans_dropped_total ${this.gauges.otelDropped()}`);
    }
    if (this.gauges.otelQueueDepth) {
      out.push("# HELP ais_gateway_otel_queue_depth OpenTelemetry spans waiting to be exported.", "# TYPE ais_gateway_otel_queue_depth gauge", `ais_gateway_otel_queue_depth ${this.gauges.otelQueueDepth()}`);
    }
    for (const section of this.sections) out.push(...section());
    return `${out.join("\n")}\n`;
  }
}
