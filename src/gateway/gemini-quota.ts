import type { PoolUsage } from "../identities/pool/adapter.ts";
import {
  GEMINI_DAILY_BASE,
  GEMINI_PROD_BASE,
  GEMINI_QUOTA_METHOD,
  googleErrorDetail,
  jsonShape,
  missingScope,
  parseModelQuota,
  parseQuotaSummary,
  redactedErrorDetails,
  GEMINI_LIST_METHOD,
  validationRequiredText,
  validationUrlHost,
  type GeminiModelQuota,
  type GeminiQuotaBucket,
  type GoogleErrorDetail,
} from "./gemini-wire.ts";
import { geminiUserAgent } from "./providers/gemini.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../identities/gemini-oauth.ts";
import type { ProviderCredential } from "./providers/shared.ts";
import type { GatewayProvider } from "./types.ts";
import type { FetchUsage } from "./usage-source.ts";
import { geminiCreditTypes } from "./gemini-settings.ts";
import { creditExtraUsage, type GeminiState } from "./gemini-state.ts";

/**
 * The quota windows of one Google One AI Ultra login, read from Google. The Gemini web usage page shows exactly two limits: "Current
 * usage" (the 5-hour pool) and "Weekly limit" (owner fact, 29 Nov 2026; there is no monthly limit). So the reading holds at most two
 * windows per group: the 5-hour and the weekly window of the Gemini group and of the third-party group (Claude and GPT models), whichever Google sends. No monthly or Argon window is shown. The usage fetcher (`withGeminiUsage`) adds one window for each model that `fetchAvailableModels` gives a quota with a share below 1 or a reset (30 Nov 2026); `fetchGeminiUsage` itself still makes the one summary call. The one source is
 * `retrieveUserQuotaSummary {"project"}` on the production host, with the daily host as fallback (an Antigravity method): groups of buckets (`gemini-5h`, `gemini-weekly`,
 * `3p-5h`, ...) with `remainingFraction` and `resetTime`. Only its Gemini and third-party 5-hour and weekly buckets are windows. The Gemini CLI's own
 * `retrieveUserQuota` call is NOT made (see `docs/agents/gateway.md`, "Gemini CLI quota call: not used"). The reading is real data
 * from Google, never an estimate. A failed read is an error reading (no windows), never a zero: the usage source then keeps the last
 * good figure as stale and the limits page shows the reason. When Google gives no weekly limit, the reading says so in `note`; a
 * weekly figure is never invented. When Google refuses the call with `VALIDATION_REQUIRED`, the note (or the error) holds the account
 * verification step.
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

/**
 * One call with the summary User-Agent (`antigravity/1.0`). When the string sent is the Antigravity CLI one (a caller passes it) and
 * Google answers 403 VALIDATION_REQUIRED, Google refuses the client string, not the account: the call goes once more with
 * `antigravity/1.0`. A VALIDATION_REQUIRED answer for `antigravity/1.0` itself, or with the env override set, is final.
 */
export async function postJson(cred: ProviderCredential, method: string, body: string, doFetch: typeof fetch, signal?: AbortSignal, userAgent: string = geminiUserAgent("summary")): Promise<PostResult> {
  const first = await postJsonOnce(cred, method, body, doFetch, signal, userAgent);
  if (first.ok || first.http !== 403 || !first.detail?.validationRequired || userAgent !== ANTIGRAVITY_CLIENT_USER_AGENT || process.env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim() || signal?.aborted) return first;
  const second = await postJsonOnce(cred, method, body, doFetch, signal, ANTIGRAVITY_USER_AGENT);
  return second.ok || second.http !== 403 || !second.detail?.validationRequired ? second : first;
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
const hasLabel = (windows: Window[], label: string): boolean => windows.some((w) => w.label === label);

/**
 * The 5-hour and weekly buckets of the Gemini group and of the third-party group (Claude and GPT models) of the summary. A bucket with
 * no scope counts as Gemini. Which groups Google sends depends on the account: one account gets only the third-party group
 * (`3p-5h`, `3p-weekly`). Argon and other per-model buckets are left out.
 */
const isShown = (b: GeminiQuotaBucket): boolean => SHOWN_WINDOWS.has(b.window) && (b.scope === undefined || b.scope === "Gemini" || b.scope === "Third-party");

/** The most per-model windows one reading carries. */
const MAX_MODEL_WINDOWS = 40;

/**
 * One window for each model that `fetchAvailableModels` gives a `quotaInfo` with a known share below 1 or a reset time. The label is the
 * model's display name in the answer (the id when it has none): no model name is fixed in the code. `model` is the id, so the pick
 * counts the window for requests to that model only. A model whose share is unknown (a reset and no figure) is no window.
 * Best effort: a failed or unreadable list gives no window and never fails the reading.
 */
export async function readModelQuota(cred: ProviderCredential, doFetch: typeof fetch, now: number, signal?: AbortSignal): Promise<GeminiModelQuota[]> {
  if (!cred.projectId) return [];
  const read = await postJsonTo(GEMINI_DAILY_BASE, cred, GEMINI_LIST_METHOD, JSON.stringify({ project: cred.projectId }), doFetch, signal, geminiUserAgent("list"));
  return read.ok ? (parseModelQuota(read.json, now) ?? []) : [];
}

async function readModelWindows(cred: ProviderCredential, doFetch: typeof fetch, now: number, signal?: AbortSignal): Promise<Window[]> {
  const out: Window[] = [];
  for (const q of await readModelQuota(cred, doFetch, now, signal)) {
    if (q.remaining === undefined || (q.remaining >= 1 && q.resetsAt === undefined)) continue;
    out.push({ label: q.displayName ?? q.model, utilization: pct(q.remaining), ...(q.resetsAt ? { resetsAt: q.resetsAt } : {}), model: q.model });
    if (out.length >= MAX_MODEL_WINDOWS) break;
  }
  return out;
}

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
    windows = onePerLabel(known.map(bucketWindow));
    if (known.length === 0) {
      why = parsed && parsed.length > 0 ? `${GEMINI_QUOTA_METHOD} gave no trusted 5-hour or weekly figure` : parsed ? `${GEMINI_QUOTA_METHOD} listed no usable bucket` : `${GEMINI_QUOTA_METHOD} answered an unknown shape`;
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
  // Google asks the owner to verify the account: the note says how (the link may carry account ids, so it stays out of every log line).
  const verify = summary.ok ? undefined : summary.detail?.validationRequired ? summary.detail : undefined;
  const verifyText = verify ? validationRequiredText(verify.validationUrl) : undefined;
  if (!hasLabel(windows, FIVE_HOUR)) return failed(`${why || (unknown.length > 0 ? `${GEMINI_QUOTA_METHOD} gave no trusted 5-hour figure` : "Google gave no 5-hour limit")}${verifyText ? `. ${verifyText}` : ""}`);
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
    const [usage, perModel] = await Promise.all([fetchGeminiUsage(cred, doFetch, now, undefined, logOnce(identity), identity), readModelWindows(cred, doFetch, now(), undefined).catch((): Window[] => [])]);
    // The per-model windows join after the status is set: one full model never marks the whole login rate-limited.
    if (usage.status !== "unavailable" && perModel.length > 0) usage.windows = [...(usage.windows ?? []), ...perModel];
    // A read where the one quota call was answered ends the trouble of this login: if it breaks again, the line is logged again. A
    // refused call keeps the once-only log. The summary call is the only call, so a reading that is not `unavailable` has no refusal.
    if (usage.status !== "unavailable") logged.delete(identity);
    const extra = creditExtraUsage(state.creditsOf(identity), geminiCreditTypes().length > 0, state.replica);
    return extra && usage.status !== "unavailable" ? { ...usage, extraUsage: extra } : usage;
  };
}
