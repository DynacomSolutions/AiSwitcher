import type { PoolUsage } from "../identities/pool/adapter.ts";
import {
  GEMINI_CLI_QUOTA_METHOD,
  GEMINI_DAILY_BASE,
  GEMINI_PROD_BASE,
  GEMINI_QUOTA_METHOD,
  geminiCliUserAgent,
  geminiFamilyOf,
  googleErrorDetail,
  jsonShape,
  missingScope,
  parseCliQuota,
  parseQuotaSummary,
  redactedErrorDetails,
  validationRequiredText,
  validationUrlHost,
  type GeminiCliBucket,
  type GeminiQuotaBucket,
  type GoogleErrorDetail,
} from "./gemini-wire.ts";
import { geminiUserAgent } from "./providers/gemini.ts";
import type { ProviderCredential } from "./providers/shared.ts";
import type { GatewayProvider } from "./types.ts";
import type { FetchUsage } from "./usage-source.ts";
import { geminiCreditTypes } from "./gemini-settings.ts";
import { creditExtraUsage, type GeminiState } from "./gemini-state.ts";

/**
 * The quota windows of one Google One AI Ultra login, read from Google. The Gemini web usage page shows exactly two limits: "Current
 * usage" (the 5-hour pool) and "Weekly limit" (owner fact, 29 Nov 2026; there is no monthly limit). So the reading holds at most two
 * windows: the 5-hour and the weekly window. No monthly, third-party, Argon or per-model window is shown. The sources, in order:
 * 1. `retrieveUserQuota {"project"}` on the production host with the Gemini CLI's own headers: the call behind `/stats` in
 *    `@google/gemini-cli`. Its answer is `buckets[]` for each model; the CLI type names no window, so it gives a window only when a
 *    bucket's own words name one.
 * 2. `retrieveUserQuotaSummary {"project"}` on the daily host (an Antigravity method, not used by the CLI): groups of buckets
 *    (`gemini-5h`, `gemini-weekly`, `3p-5h`, ...) with `remainingFraction` and `resetTime`. It is read unless the CLI already named
 *    both windows. Only its Gemini 5-hour and weekly buckets are windows.
 * Both are real readings from Google, never an estimate. A failed read is an error reading (no windows), never a zero: the usage
 * source then keeps the last good figure as stale and the limits page shows the reason. When Google gives no weekly limit, the
 * reading says so in `note`; a weekly figure is never invented. When Google refuses a call with `VALIDATION_REQUIRED`, the note (or
 * the error) holds the account verification step.
 */

const READ_TIMEOUT_MS = 10_000;
/** The most bytes of a refusal body that are read: the rest is cancelled, never buffered. */
const MAX_ERROR_BODY_BYTES = 64 * 1024;

/** The first `cap` bytes of a body as text, read in chunks. The stream is cancelled at the cap. A broken read gives what was read so far. */
async function readCappedText(res: Response, cap: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < cap) {
      const r = await reader.read();
      if (r.done) break;
      const take = r.value.subarray(0, cap - size);
      chunks.push(take);
      size += take.length;
    }
  } catch {
    // keep what was read
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(bytes);
}

interface Reading {
  windows: NonNullable<PoolUsage["windows"]>;
}

const pct = (remaining: number): number => Math.round((1 - remaining) * 1000) / 10;

const bucketLabel = (b: GeminiQuotaBucket): string => (b.window === "5h" ? "five-hour" : b.window === "weekly" ? "seven-day" : b.window === "monthly" ? "monthly" : b.window || b.id);

/** A bucket with a known share as a window. Only these feed utilisation, selection and holds. */
function bucketWindow(b: GeminiQuotaBucket & { remaining: number }): NonNullable<PoolUsage["windows"]>[number] {
  return { label: bucketLabel(b), utilization: pct(b.remaining), ...(b.resetsAt ? { resetsAt: b.resetsAt } : {}), ...(b.scope ? { model: b.scope } : {}) };
}

const ictParts = (ms: number, zone: string, name: "short" | undefined): string => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: zone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(name ? { timeZoneName: name } : {}) }).formatToParts(ms);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("day")} ${get("month")} ${get("hour")}:${get("minute")}${name ? ` ${get("timeZoneName")}` : ""}`;
};

/** A reset instant as Bangkok time (ICT) with the UK time next to it, for example `29 Nov 14:30 ICT (07:30 GMT)`. */
export function formatResetIct(iso: string): string {
  const ms = Date.parse(iso);
  const ict = ictParts(ms, "Asia/Bangkok", undefined);
  return `${ict} ICT (${ictParts(ms, "Europe/London", "short").replace(/^\d+ \w+ /, "")})`;
}

/**
 * A bucket with no trusted share as text for the reading's `note`: display only, with no number. It is never a window, so it can not
 * feed a utilisation, a selection or a hold.
 */
function unknownBucketText(b: GeminiQuotaBucket): string {
  const name = [b.scope, bucketLabel(b)].filter(Boolean).join(" ");
  return `${name}: unknown${b.resetsAt ? `, resets at ${formatResetIct(b.resetsAt)}` : ""}`;
}

/** The host of the verification link in a refusal, for the log (the host only: the full link can carry account ids). */
function hostOf(detail: GoogleErrorDetail | undefined): string | undefined {
  return validationUrlHost(detail?.validationUrl);
}

type PostResult = { ok: true; json: unknown } | { ok: false; error: string; http?: number; detail?: GoogleErrorDetail; details?: unknown[] };

/**
 * The text for a refused call. With Google's own words (status, reason, message) it reads `HTTP 403 PERMISSION_DENIED: <reason>`; with
 * none it keeps the plain form `<method> answered HTTP <code>`. A token that lacks a scope adds the one step that helps.
 */
export function describeRefusal(method: string, http: number, detail?: GoogleErrorDetail): string {
  if (!detail) return `${method} answered HTTP ${http}`;
  const tail = [detail.reason, detail.message].filter((p): p is string => Boolean(p));
  const words = `HTTP ${http}${detail.status ? ` ${detail.status}` : ""}${tail.length > 0 ? `: ${tail[0]}${tail[1] ? ` (${tail[1]})` : ""}` : ""}`;
  return missingScope(detail) ? `${words}; the login lacks a Google scope, sign in again on the console Auth page` : words;
}

/**
 * The headers of an Antigravity CLI call, as the open-source clients send them (cortexkit antigravity-auth `fetchQuotaSummary`, OmniRoute
 * `getAntigravityContentHeaders`): the CLI `User-Agent`, the bearer token, JSON content and gzip. No `Accept` and no other header.
 */
export function geminiQuotaHeaders(accessToken: string): Record<string, string> {
  return { "user-agent": geminiUserAgent(), authorization: `Bearer ${accessToken}`, "content-type": "application/json", "accept-encoding": "gzip" };
}

/**
 * The headers of a Gemini CLI call (`requestPost` in `@google/gemini-cli-core`): the CLI `User-Agent`, the bearer token and JSON content.
 * The CLI sends no other header of its own.
 */
export function geminiCliQuotaHeaders(accessToken: string): Record<string, string> {
  return { "user-agent": geminiCliUserAgent(), authorization: `Bearer ${accessToken}`, "content-type": "application/json" };
}

interface Target {
  base: string;
  headers: (accessToken: string) => Record<string, string>;
}

const ANTIGRAVITY: Target = { base: GEMINI_DAILY_BASE, headers: geminiQuotaHeaders };
const CLI: Target = { base: GEMINI_PROD_BASE, headers: geminiCliQuotaHeaders };

async function postJson(cred: ProviderCredential, method: string, body: string, doFetch: typeof fetch, signal?: AbortSignal, target: Target = ANTIGRAVITY): Promise<PostResult> {
  try {
    const res = await doFetch(`${target.base}/v1internal:${method}`, {
      method: "POST",
      headers: target.headers(cred.accessToken),
      body,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) : AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: "manual",
    });
    if (!res.ok) {
      // Google's refusal names its status and reason; the body is read (capped) only for those and a cleaned message, never copied whole.
      const text = await readCappedText(res, MAX_ERROR_BODY_BYTES);
      const detail = text ? googleErrorDetail(text, cred.projectId) : undefined;
      const details = text ? redactedErrorDetails(text, cred.projectId) : undefined;
      return { ok: false, error: describeRefusal(method, res.status, detail), http: res.status, ...(detail ? { detail } : {}), ...(details ? { details } : {}) };
    }
    return { ok: true, json: await res.json() };
  } catch (err) {
    // The text of a network error can carry a URL: only its kind is kept.
    return { ok: false, error: `${method} could not be read (${err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network error"})` };
  }
}

type Window = NonNullable<PoolUsage["windows"]>[number];
type CliKnown = GeminiCliBucket & { remaining: number };

/**
 * The two windows the reading shows, as the Gemini web usage page shows them (owner fact, 29 Nov 2026): "Current usage" (the 5-hour
 * pool) and "Weekly limit". The page has no monthly limit. Per-model, third-party and Argon windows are left out.
 */
const SHOWN_WINDOWS: ReadonlySet<string> = new Set(["5h", "weekly"]);
const FIVE_HOUR = "five-hour";
const SEVEN_DAY = "seven-day";
const windowText = (w: string): string => (w === "5h" ? "5-hour" : w === "weekly" ? "weekly" : w);
const hasLabel = (windows: Window[], label: string): boolean => windows.some((w) => w.label === label);

/** The CLI buckets whose own words name a shown window, as Gemini-scope windows. A third-party model's bucket is left out. */
function cliWindows(buckets: CliKnown[]): Window[] {
  return buckets
    .filter((b) => b.window !== undefined && SHOWN_WINDOWS.has(b.window) && geminiFamilyOf(b.model) !== "Third-party")
    .map((b) => ({ label: b.window === "5h" ? FIVE_HOUR : SEVEN_DAY, utilization: pct(b.remaining), model: "Gemini", ...(b.resetsAt ? { resetsAt: b.resetsAt } : {}) }));
}

/** The Gemini-scope 5-hour and weekly buckets of the summary (a bucket with no scope counts as Gemini). */
const isShown = (b: GeminiQuotaBucket): boolean => SHOWN_WINDOWS.has(b.window) && (b.scope === undefined || b.scope === "Gemini");

/** One log line with the whole `error.details` of a refused quota call, links cut to their host and ids and tokens removed. */
function logRefusedDetails(log: ((line: string) => void) | undefined, method: string, r: PostResult, identity?: string): void {
  if (r.ok || r.http === undefined) return;
  log?.(JSON.stringify({ event: "gemini-quota-refused-details", ...(identity ? { identity } : {}), method, http: r.http, details: r.details ?? [] }));
}

/**
 * The quota windows of one login as a usage reading. Never throws: a failed read is a reading with status `unavailable` and the reason.
 * The windows are the 5-hour limit and the weekly limit. When Google gives no weekly limit, `note` says so and lists the windows
 * Google did name. `log` gets one line with the key paths (never values) of an
 * answer that held no usable bucket, one line with Google's status and reason when the summary call is refused, and one
 * `gemini-quota-refused-details` line with the redacted `error.details` of every refused call.
 */
export async function fetchGeminiUsage(cred: ProviderCredential, doFetch: typeof fetch = fetch, now: () => number = Date.now, signal?: AbortSignal, log?: (line: string) => void, identity?: string): Promise<PoolUsage> {
  const capturedAt = new Date(now()).toISOString();
  const failed = (error: string): PoolUsage => ({ status: "unavailable", windows: [], error, capturedAt });
  if (!cred.projectId) return failed("this Gemini login has no Cloud Code project; log in again");
  const projectBody = JSON.stringify({ project: cred.projectId });
  const offered = new Set<string>();
  // 1. The CLI's own call.
  const cli = await postJson(cred, GEMINI_CLI_QUOTA_METHOD, projectBody, doFetch, signal, CLI);
  let cliBuckets: GeminiCliBucket[] = [];
  let cliWhy = "";
  if (cli.ok) {
    const parsed = parseCliQuota(cli.json, now());
    if (parsed) cliBuckets = parsed;
    else {
      cliWhy = `${GEMINI_CLI_QUOTA_METHOD} answered an unknown shape`;
      log?.(JSON.stringify({ event: "gemini-quota-cli-shape", keys: jsonShape(cli.json) }));
    }
  } else {
    cliWhy = cli.error;
    logRefusedDetails(log, GEMINI_CLI_QUOTA_METHOD, cli, identity);
  }
  const cliKnown = cliBuckets.filter((b): b is CliKnown => b.remaining !== undefined);
  for (const b of cliBuckets) if (b.window) offered.add(b.window);
  let windows = cliWindows(cliKnown);
  // 2. The summary, unless the CLI answer already named both shown windows.
  const unknown: string[] = [];
  let why = "";
  let summary: PostResult | undefined;
  if (!(hasLabel(windows, FIVE_HOUR) && hasLabel(windows, SEVEN_DAY))) {
    summary = await postJson(cred, GEMINI_QUOTA_METHOD, projectBody, doFetch, signal);
    if (summary.ok) {
      const parsed = parseQuotaSummary(summary.json, now());
      for (const b of parsed ?? []) if (b.scope === undefined || b.scope === "Gemini") offered.add(b.window);
      const known = (parsed ?? []).filter((b): b is GeminiQuotaBucket & { remaining: number } => b.remaining !== undefined && isShown(b));
      for (const b of parsed ?? []) if (b.remaining === undefined && isShown(b)) unknown.push(unknownBucketText(b));
      if (known.length > 0) windows = [...known.map(bucketWindow), ...windows.filter((w) => !known.some((k) => bucketLabel(k) === w.label))];
      else {
        why = parsed && parsed.length > 0 ? `${GEMINI_QUOTA_METHOD} gave no trusted 5-hour or weekly figure for Gemini` : parsed ? `${GEMINI_QUOTA_METHOD} listed no usable bucket` : `${GEMINI_QUOTA_METHOD} answered an unknown shape`;
        log?.(JSON.stringify({ event: "gemini-quota-summary-shape", outcome: parsed ? "no-usable-bucket" : "unknown-shape", keys: jsonShape(summary.json) }));
      }
    } else {
      why = summary.error;
      if (summary.http !== undefined) {
        const urlHost = hostOf(summary.detail);
        log?.(JSON.stringify({ event: "gemini-quota-summary-refused", ...(identity ? { identity } : {}), http: summary.http, ...(summary.detail?.status ? { status: summary.detail.status } : {}), ...(summary.detail?.reason ? { reason: summary.detail.reason } : {}), ...(summary.detail?.message ? { message: summary.detail.message } : {}), ...(missingScope(summary.detail) ? { action: "sign-in-again" } : {}), ...(summary.detail?.validationRequired ? { validationRequired: true, ...(urlHost ? { validationUrlHost: urlHost } : {}) } : {}) }));
      }
      logRefusedDetails(log, GEMINI_QUOTA_METHOD, summary, identity);
    }
  }
  // Google asks the owner to verify the account: the note says how (the link may carry account ids, so it stays out of every log line).
  const verify = [cli, summary].map((r) => (r && !r.ok ? r.detail : undefined)).find((d) => d?.validationRequired);
  const verifyText = verify ? validationRequiredText(verify.validationUrl) : undefined;
  if (!hasLabel(windows, FIVE_HOUR)) return failed(`${[cliWhy, why || (unknown.length > 0 ? `${GEMINI_QUOTA_METHOD} gave no trusted 5-hour figure for Gemini` : "Google gave no 5-hour limit")].filter(Boolean).join("; ")}${verifyText ? `. ${verifyText}` : ""}`);
  const notes: string[] = [];
  if (!hasLabel(windows, SEVEN_DAY)) {
    const names = [...offered].sort().map(windowText).join(", ");
    notes.push(`Google gave no weekly limit${names ? ` (its answer names: ${names})` : ""}; only the 5-hour limit is shown`);
  }
  if (verifyText) notes.push(verifyText);
  if (unknown.length > 0) notes.push(`Share not given by Google, not used for any decision: ${unknown.join("; ")}`);
  const note = notes.length > 0 ? notes.join(". ") : undefined;
  // No `maxUtilization`: a window limits one family of models only. The reserve and the pick read the windows that apply to the
  // request's model (select.ts `usageForModel`).
  const max = Math.max(...windows.map((w) => w.utilization));
  return { status: max >= 100 ? "rate-limited" : "live", windows, ...(note ? { note } : {}), capturedAt };
}

/** The usage fetcher with the Gemini branch: the member's own credential reads its own quota; credits seen in answers join the reading. */
export function withGeminiUsage(
  creds: { get(provider: GatewayProvider, identity: string): Promise<ProviderCredential> },
  state: GeminiState,
  base: FetchUsage,
  doFetch: typeof fetch = fetch,
  now: () => number = Date.now,
  log: (line: string) => void = (line) => console.log(line),
): FetchUsage {
  // The shape of an unreadable summary and the refusal of the summary call are logged once for each distinct line and each usage fetcher
  // (one for each gateway instance, not once per process): the poll repeats them every few minutes.
  const logged = new Map<string, Set<string>>();
  let capLogged = false;
  const total = (): number => [...logged.values()].reduce((n, set) => n + set.size, 0);
  const logOnce = (identity: string) => (line: string): void => {
    const lines = logged.get(identity) ?? new Set<string>();
    if (lines.has(line)) return;
    if (total() >= 64) {
      if (!capLogged) {
        capLogged = true;
        log(JSON.stringify({ event: "gemini-quota-log-cap-reached", cap: 64 }));
      }
      return;
    }
    lines.add(line);
    logged.set(identity, lines);
    log(line);
  };
  return async (provider, identity, opts) => {
    if (provider !== "gemini") return base(provider, identity, opts);
    let cred: ProviderCredential;
    try {
      cred = await creds.get("gemini", identity);
    } catch (err) {
      // A blocked or dead login is read as it is: the row says why, with a fixed text (no token, no provider text).
      const code = (err as { code?: unknown } | null)?.code;
      return { status: "unavailable", windows: [], error: code === "login-blocked" ? "Google blocked this login (terms of service): sign in again after checking the Google account" : code === "login-dead" ? "the Google login is dead: sign in again on the console Auth page" : "the Gemini credential is not available", capturedAt: new Date(now()).toISOString() };
    }
    const usage = await fetchGeminiUsage(cred, doFetch, now, undefined, logOnce(identity), identity);
    // A good read ends the trouble of this login: if it breaks again, the line is logged again.
    if (usage.status !== "unavailable") logged.delete(identity);
    const extra = creditExtraUsage(state.creditsOf(identity), geminiCreditTypes().length > 0, state.replica);
    return extra && usage.status !== "unavailable" ? { ...usage, extraUsage: extra } : usage;
  };
}
