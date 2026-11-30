import type { PoolUsage } from "../identities/pool/adapter.ts";
import {
  GEMINI_DAILY_BASE,
  GEMINI_PROD_BASE,
  GEMINI_QUOTA_METHOD,
  googleErrorDetail,
  jsonShape,
  missingScope,
  parseQuotaSummary,
  redactedErrorDetails,
  type GeminiQuotaBucket,
  type GoogleErrorDetail,
} from "./gemini-wire.ts";
import { geminiUserAgent } from "./gemini-ua.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../identities/gemini-oauth.ts";
import type { ProviderCredential } from "./providers/shared.ts";
import type { GatewayProvider } from "./types.ts";
import type { FetchUsage } from "./usage-source.ts";
import { geminiCreditTypes } from "./gemini-settings.ts";
import { creditExtraUsage, type GeminiState } from "./gemini-state.ts";

/**
 * The quota windows of one Google One AI Ultra login, read from Google. The Gemini web usage page shows exactly two limits: "Current
 * usage" (the 5-hour pool) and "Weekly limit" (owner fact, 29 Nov 2026; there is no monthly limit). So the reading holds at most two
 * windows per group: the 5-hour and the weekly window of the Gemini group and of the third-party group (Claude and GPT models), whichever Google sends. No monthly, Argon or per-model window is shown (owner rule, 30 Nov 2026: the per-model windows of PR 1029 came back by mistake and are removed; the Models page keeps its own per-model quota). The usage fetcher makes the one summary call and nothing else. The one source is
 * `retrieveUserQuotaSummary {"project"}` on the production host, with the daily host as fallback (an Antigravity method): groups of buckets (`gemini-5h`, `gemini-weekly`,
 * `3p-5h`, ...) with `remainingFraction` and `resetTime`. Only its Gemini and third-party 5-hour and weekly buckets are windows. The Gemini CLI's own
 * `retrieveUserQuota` call is NOT made (see `docs/agents/gateway.md`, "Gemini CLI quota call: not used"). The reading is real data
 * from Google, never an estimate. A failed read is an error reading (no windows), never a zero: the usage source then keeps the last
 * good figure as stale and the limits page shows the reason. When Google gives no weekly limit, the reading says so in `note`; a
 * weekly figure is never invented. When Google refuses the call with `VALIDATION_REQUIRED`, the error is the plain fact
 * `Google refused the quota read (HTTP 403 VALIDATION_REQUIRED)`: no link, no step for the owner and no Google text.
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

/** `fallback` is set when the answer came from the read with `antigravity/1.0` after Google refused the client string (see `postJson`). */
type PostResult = { ok: true; json: unknown; fallback?: true } | { ok: false; error: string; http?: number; detail?: GoogleErrorDetail; details?: unknown[] };

/**
 * The text for a refused call. With Google's own words (status, reason, message) it reads `HTTP 403 PERMISSION_DENIED: <reason>`; with
 * none it keeps the plain form `<method> answered HTTP <code>`. A token that lacks a scope adds the one step that helps.
 */
export function describeRefusal(method: string, http: number, detail?: GoogleErrorDetail): string {
  if (!detail) return `${method} answered HTTP ${http}`;
  // A VALIDATION_REQUIRED refusal is reported as a plain fact: no link, no step for the owner, no Google text.
  if (detail.validationRequired) return `Google refused the ${method === GEMINI_QUOTA_METHOD ? "quota read" : "call"} (HTTP ${http} VALIDATION_REQUIRED)`;
  const tail = [detail.reason, detail.message].filter((p): p is string => Boolean(p));
  const words = `HTTP ${http}${detail.status ? ` ${detail.status}` : ""}${tail.length > 0 ? `: ${tail[0]}${tail[1] ? ` (${tail[1]})` : ""}` : ""}`;
  return missingScope(detail) ? `${words}; the login lacks a Google scope, sign in again on the console Auth page` : words;
}

/**
 * The headers of an Antigravity CLI call, as the open-source clients send them (cortexkit antigravity-auth `fetchQuotaSummary`, OmniRoute
 * `getAntigravityContentHeaders`): the CLI `User-Agent`, the bearer token, JSON content and gzip. No `Accept` and no other header.
 */
export function geminiQuotaHeaders(accessToken: string, userAgent: string = geminiUserAgent("summary")): Record<string, string> {
  return { "user-agent": userAgent, authorization: `Bearer ${accessToken}`, "content-type": "application/json", "accept-encoding": "gzip" };
}

async function postJsonTo(base: string, cred: ProviderCredential, method: string, body: string, doFetch: typeof fetch, signal?: AbortSignal, userAgent?: string): Promise<PostResult> {
  try {
    const res = await doFetch(`${base}/v1internal:${method}`, {
      method: "POST",
      headers: geminiQuotaHeaders(cred.accessToken, userAgent),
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

/**
 * The summary call goes to the production host first: it is the only host that sends `resetTime` (proved live, 30 Nov 2026, with the
 * one Antigravity `User-Agent`; the daily host answers 200 with the shares but no reset). The daily host is the fallback only when the
 * production call fails in a way that another host may fix: no answer (network error or timeout) or HTTP 404 or 5xx. A refusal such as
 * 401 or 403 is final: the same login and client identity get the same refusal on the daily host, so it is not asked twice.
 */
const retryOnOtherHost = (r: PostResult): boolean => !r.ok && (r.http === undefined || r.http === 404 || r.http >= 500);

async function postJsonOnce(cred: ProviderCredential, method: string, body: string, doFetch: typeof fetch, signal?: AbortSignal, userAgent?: string): Promise<PostResult> {
  const prod = await postJsonTo(GEMINI_PROD_BASE, cred, method, body, doFetch, signal, userAgent);
  if (!retryOnOtherHost(prod) || signal?.aborted) return prod;
  const daily = await postJsonTo(GEMINI_DAILY_BASE, cred, method, body, doFetch, signal, userAgent);
  // When both hosts fail the first reason stays: it names the production host's answer, the one that sends the reset times.
  return daily.ok ? daily : prod;
}

/** The plain fact in the reading's `note` when the figures came from the fallback read. No link, no step for the owner, no Google text. */
export const FALLBACK_NOTE = "Google refused the quota read for the client string (HTTP 403 VALIDATION_REQUIRED). These figures come from the fallback read and can lack the Gemini limits.";

/**
 * The gateway's OWN quota read (for the console), not a client call. It sends the Antigravity CLI string first (`geminiUserAgent("summary")`):
 * with it Google answers 200 with both groups, Gemini and third-party (Claude and GPT models), once the Google account is verified. When
 * Google answers 403 VALIDATION_REQUIRED, it refuses the full client identity until the Google account is verified; `antigravity/1.0` is a
 * lesser client identity that still answered 200 in the same proof, but with the third-party group only (30 Nov 2026). So the read goes once more with
 * `antigravity/1.0` and the result is flagged `fallback`: the reading says so in its `note`. Only a 2xx fallback answer is used: when the
 * fallback fails in any way (403, 5xx, timeout, network error), the FIRST result is returned, so the reading reports the client-string
 * refusal. A suspension, another reason, a call for `antigravity/1.0` itself, or the env override set: no fallback. Client calls are never retried (see `app.ts`).
 */
export async function postJson(cred: ProviderCredential, method: string, body: string, doFetch: typeof fetch, signal?: AbortSignal, userAgent: string = geminiUserAgent("summary")): Promise<PostResult> {
  const first = await postJsonOnce(cred, method, body, doFetch, signal, userAgent);
  if (first.ok || first.http !== 403 || !first.detail?.validationRequired || userAgent !== ANTIGRAVITY_CLIENT_USER_AGENT || process.env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim() || signal?.aborted) return first;
  const second = await postJsonOnce(cred, method, body, doFetch, signal, ANTIGRAVITY_USER_AGENT);
  return second.ok ? { ...second, fallback: true } : first;
}

type Window = NonNullable<PoolUsage["windows"]>[number];
/**
 * The two windows the reading shows, as the Gemini web usage page shows them (owner fact, 29 Nov 2026): "Current usage" (the 5-hour
 * pool) and "Weekly limit". The page has no monthly limit. Per-model, third-party and Argon windows are left out.
 */
const SHOWN_WINDOWS: ReadonlySet<string> = new Set(["5h", "weekly"]);
const FIVE_HOUR = "five-hour";
const SEVEN_DAY = "seven-day";
const windowText = (w: string): string => (w === "5h" ? "5-hour" : w === "weekly" ? "weekly" : w);
/** One window for each label and group: when a label appears more than once in a group, the one with the highest use stays. Order of first sight is kept. */
function onePerLabel(windows: Window[]): Window[] {
  const best = new Map<string, Window>();
  for (const w of windows) {
    const key = `${w.model ?? ""}\u0000${w.label}`;
    const have = best.get(key);
    if (have === undefined || w.utilization > have.utilization) best.set(key, w);
  }
  return [...best.values()];
}
/** The Gemini web usage page order (owner reference, 30 Nov 2026): Gemini group first, then third-party; in each group 5-hour first, then weekly. Stable. */
function inPageOrder(windows: Window[]): Window[] {
  const group = (w: Window): number => (w.model === undefined || w.model === "Gemini" ? 0 : w.model === "Third-party" ? 1 : 2);
  const length = (w: Window): number => (w.label === FIVE_HOUR ? 0 : w.label === SEVEN_DAY ? 1 : 2);
  return windows.map((w, i) => ({ w, i })).sort((a, b) => group(a.w) - group(b.w) || length(a.w) - length(b.w) || a.i - b.i).map((x) => x.w);
}
const hasLabel = (windows: Window[], label: string): boolean => windows.some((w) => w.label === label);

/**
 * The 5-hour and weekly buckets of the Gemini group and of the third-party group (Claude and GPT models) of the summary. A bucket with
 * no scope counts as Gemini. Which groups Google sends depends on the account: one account gets only the third-party group
 * (`3p-5h`, `3p-weekly`). Argon and other per-model buckets are left out.
 */
const isShown = (b: GeminiQuotaBucket): boolean => SHOWN_WINDOWS.has(b.window) && (b.scope === undefined || b.scope === "Gemini" || b.scope === "Third-party");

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
  let windows: Window[] = [];
  const unknown: string[] = [];
  let why = "";
  const summary = await postJson(cred, GEMINI_QUOTA_METHOD, projectBody, doFetch, signal);
  if (summary.ok) {
    const parsed = parseQuotaSummary(summary.json, now());
    for (const b of parsed ?? []) if (b.scope === undefined || b.scope === "Gemini" || b.scope === "Third-party") offered.add(b.window);
    const known = (parsed ?? []).filter((b): b is GeminiQuotaBucket & { remaining: number } => b.remaining !== undefined && isShown(b));
    for (const b of parsed ?? []) if (b.remaining === undefined && isShown(b)) unknown.push(unknownBucketText(b));
    windows = inPageOrder(onePerLabel(known.map(bucketWindow)));
    if (known.length === 0) {
      why = parsed && parsed.length > 0 ? `${GEMINI_QUOTA_METHOD} gave no trusted 5-hour or weekly figure` : parsed ? `${GEMINI_QUOTA_METHOD} listed no usable bucket` : `${GEMINI_QUOTA_METHOD} answered an unknown shape`;
      log?.(JSON.stringify({ event: "gemini-quota-summary-shape", outcome: parsed ? "no-usable-bucket" : "unknown-shape", keys: jsonShape(summary.json) }));
    }
  } else {
    why = summary.error;
    if (summary.http !== undefined) {
      log?.(JSON.stringify({ event: "gemini-quota-summary-refused", ...(identity ? { identity } : {}), http: summary.http, ...(summary.detail?.status ? { status: summary.detail.status } : {}), ...(summary.detail?.reason ? { reason: summary.detail.reason } : {}), ...(summary.detail?.message ? { message: summary.detail.message } : {}), ...(missingScope(summary.detail) ? { action: "sign-in-again" } : {}), ...(summary.detail?.validationRequired ? { validationRequired: true } : {}) }));
    }
    logRefusedDetails(log, GEMINI_QUOTA_METHOD, summary, identity);
  }
  if (!hasLabel(windows, FIVE_HOUR)) return failed(`${why || (unknown.length > 0 ? `${GEMINI_QUOTA_METHOD} gave no trusted 5-hour figure` : "Google gave no 5-hour limit")}`);
  const notes: string[] = [];
  if (!hasLabel(windows, SEVEN_DAY)) {
    const names = [...offered].sort().map(windowText).join(", ");
    notes.push(`Google gave no weekly limit${names ? ` (its answer names: ${names})` : ""}; only the 5-hour limit is shown`);
  }
  if (unknown.length > 0) notes.push(`Share not given by Google, not used for any decision: ${unknown.join("; ")}`);
  const fellBack = summary.ok && summary.fallback === true;
  const joined = notes.length > 0 ? notes.join(". ") : undefined;
  const note = fellBack ? (joined ? `${FALLBACK_NOTE} ${joined}` : FALLBACK_NOTE) : joined;
  // No `maxUtilization`: a window limits one family of models only. The reserve and the pick read the windows that apply to the
  // request's model (select.ts `usageForModel`).
  // The status follows the Gemini windows when Google sent them, so a full third-party window does not block Gemini models.
  const gemini = windows.filter((w) => w.model === undefined || w.model === "Gemini");
  const max = Math.max(...(gemini.length > 0 ? gemini : windows).map((w) => w.utilization));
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
    // A read where the one quota call was answered ends the trouble of this login: if it breaks again, the line is logged again. A
    // refused call keeps the once-only log. The summary call is the only call, so a reading that is not `unavailable` has no refusal.
    if (usage.status !== "unavailable") logged.delete(identity);
    const extra = creditExtraUsage(state.creditsOf(identity), geminiCreditTypes().length > 0, state.replica);
    return extra && usage.status !== "unavailable" ? { ...usage, extraUsage: extra } : usage;
  };
}
