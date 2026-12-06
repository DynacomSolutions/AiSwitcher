import type { PoolUsage } from "../identities/pool/adapter.ts";
import {
  GEMINI_DAILY_BASE,
  GEMINI_LIST_METHOD,
  GEMINI_QUOTA_METHOD,
  mapAvailableModels,
  modelQuotaRows,
  googleErrorDetail,
  jsonShape,
  parseQuotaSummary,
  quotaRefusalDetails,
  type GeminiQuotaBucket,
  type GoogleErrorDetail,
} from "./gemini-wire.ts";
import { geminiUserAgent } from "./gemini-ua.ts";
import type { ProviderCredential } from "./providers/shared.ts";
import type { GatewayProvider } from "./types.ts";
import type { FetchUsage } from "./usage-source.ts";
import { geminiCreditTypes } from "./gemini-settings.ts";
import { creditExtraUsage, type GeminiState } from "./gemini-state.ts";

/**
 * Read quota for one Google One AI login in one `retrieveUserQuotaSummary` request to the daily host.
 * Each Gemini or third-party group can have a 5-hour window and a weekly window.
 * A failed read returns an unavailable reading with the reason. The usage source keeps the last successful reading as stale.
 * If Google omits a window or its share, the reading describes the gap in `note`.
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

const bucketLabel = (b: GeminiQuotaBucket): string => (b.window === "5h" ? "five-hour" : b.window === "weekly" ? "seven-day" : b.window === "monthly" ? "monthly" : b.window || b.id);

/** A bucket with a known share as a window. Only these feed utilisation, selection and holds. */
function bucketWindow(b: GeminiQuotaBucket & { remaining: number }): NonNullable<PoolUsage["windows"]>[number] {
  return { label: bucketLabel(b), utilization: 100 - b.remaining * 100, ...(b.resetsAt ? { resetsAt: b.resetsAt } : {}), ...(b.scope ? { model: b.scope } : {}) };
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

type PostResult = { ok: true; json: unknown } | { ok: false; error: string; http?: number; detail?: GoogleErrorDetail; details?: ReturnType<typeof quotaRefusalDetails> };

function describeRefusal(http: number, detail?: GoogleErrorDetail): string {
  if (!detail) return `${GEMINI_QUOTA_METHOD} answered HTTP ${http}`;
  if (detail.validationRequired) return `Google refused the quota read (HTTP ${http} VALIDATION_REQUIRED)`;
  const words = `HTTP ${http}${detail.status ? ` ${detail.status}` : ""}${detail.reason ? `: ${detail.reason}` : ""}`;
  return detail.missingScope ? `${words}; the login lacks a Google scope, sign in again on the console Auth page` : words;
}

/**
 * The headers of an Antigravity CLI call, as the open-source clients send them (cortexkit antigravity-auth `fetchQuotaSummary`, OmniRoute
 * `getAntigravityContentHeaders`): the CLI `User-Agent`, the bearer token, JSON content and gzip. No `Accept` and no other header.
 */
function geminiQuotaHeaders(accessToken: string): Record<string, string> {
  return { "user-agent": geminiUserAgent("summary"), authorization: `Bearer ${accessToken}`, "content-type": "application/json", "accept-encoding": "gzip" };
}

/** The daily host serves the quota counters that the Antigravity client uses. Send one request per read. */
async function postQuotaSummary(cred: ProviderCredential, body: string, doFetch: typeof fetch, signal?: AbortSignal): Promise<PostResult> {
  try {
    const res = await doFetch(`${GEMINI_DAILY_BASE}/v1internal:${GEMINI_QUOTA_METHOD}`, {
      method: "POST",
      headers: geminiQuotaHeaders(cred.accessToken),
      body,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) : AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: "manual",
    });
    if (!res.ok) {
      // Read a bounded refusal body for its reviewed diagnostic fields.
      const text = await readCappedText(res, MAX_ERROR_BODY_BYTES);
      const detail = text ? googleErrorDetail(text) : undefined;
      const details = text ? quotaRefusalDetails(text) : undefined;
      return { ok: false, error: describeRefusal(res.status, detail), http: res.status, ...(detail ? { detail } : {}), ...(details ? { details } : {}) };
    }
    return { ok: true, json: await res.json() };
  } catch (err) {
    // The text of a network error can carry a URL: only its kind is kept.
    return { ok: false, error: `${GEMINI_QUOTA_METHOD} could not be read (${err instanceof Error && err.name === "TimeoutError" ? "timeout" : "network error"})` };
  }
}

/**
 * The quota of each model of one login: `fetchAvailableModels {project}` on the daily host, the call that the Antigravity client itself makes.
 * Each model with a `quotaInfo` and a stated share is one entry. A model with no stated share is left out: an unknown share is never zero.
 * A failed read gives undefined, never a figure; the caller keeps the rest of the reading.
 */
async function readModelQuota(cred: ProviderCredential, projectBody: string, doFetch: typeof fetch, signal?: AbortSignal): Promise<NonNullable<PoolUsage["modelQuota"]> | undefined> {
  try {
    const res = await doFetch(`${GEMINI_DAILY_BASE}/v1internal:${GEMINI_LIST_METHOD}`, {
      method: "POST",
      headers: geminiQuotaHeaders(cred.accessToken),
      body: projectBody,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) : AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: "manual",
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const rows = modelQuotaRows(mapAvailableModels(await res.json()));
    const out: NonNullable<PoolUsage["modelQuota"]> = [];
    for (const r of rows) {
      if (r.remainingFraction === undefined) continue;
      out.push({ model: r.model, utilization: 100 - r.remainingFraction * 100, ...(r.resetTime ? { resetsAt: r.resetTime } : {}) });
    }
    return out;
  } catch {
    return undefined;
  }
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

/** One log line with the reviewed details of a refused quota call. */
function logRefusedDetails(log: ((line: string) => void) | undefined, method: string, r: PostResult, identity?: string): void {
  if (r.ok || r.http === undefined) return;
  log?.(JSON.stringify({ event: "gemini-quota-refused-details", ...(identity ? { identity } : {}), method, http: r.http, details: r.details ?? [] }));
}

/**
 * The quota windows of one login as a usage reading. Never throws: a failed read is a reading with status `unavailable` and the reason.
 * The windows are the 5-hour limit and the weekly limit. When Google gives no weekly limit, `note` says so and lists the windows
 * Google did name. `log` gets one line with the key paths (never values) of an
 * answer that held no usable bucket, one line with Google's status and reason when the summary call is refused, and one
 * `gemini-quota-refused-details` line with the reviewed codes and durations of each refused call.
 * `withModelQuota` adds one `fetchAvailableModels` read for the per-model quota (`modelQuota`); the usage fetcher turns it on, a direct caller gets the summary alone.
 */
export async function fetchGeminiUsage(cred: ProviderCredential, doFetch: typeof fetch = fetch, now: () => number = Date.now, signal?: AbortSignal, log?: (line: string) => void, identity?: string, withModelQuota = false): Promise<PoolUsage> {
  const capturedAt = new Date(now()).toISOString();
  const failed = (error: string): PoolUsage => ({ status: "unavailable", windows: [], error, capturedAt });
  if (!cred.projectId) return failed("this Gemini login has no Cloud Code project; log in again");
  const projectBody = JSON.stringify({ project: cred.projectId });
  const offered = new Set<string>();
  let windows: Window[] = [];
  const unknown: string[] = [];
  let why = "";
  // The two reads are independent: the model list gives the per-model quota that the console shows, the summary gives the aggregate windows.
  const [summary, modelQuota] = await Promise.all([postQuotaSummary(cred, projectBody, doFetch, signal), withModelQuota ? readModelQuota(cred, projectBody, doFetch, signal) : Promise.resolve(undefined)]);
  const perModel = modelQuota && modelQuota.length > 0 ? { modelQuota } : {};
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
      log?.(JSON.stringify({ event: "gemini-quota-summary-refused", ...(identity ? { identity } : {}), http: summary.http, ...(summary.detail?.status ? { status: summary.detail.status } : {}), ...(summary.detail?.reason ? { reason: summary.detail.reason } : {}), ...(summary.detail?.missingScope ? { action: "sign-in-again" } : {}), ...(summary.detail?.validationRequired ? { validationRequired: true } : {}) }));
    }
    logRefusedDetails(log, GEMINI_QUOTA_METHOD, summary, identity);
  }
  if (windows.length === 0) {
    // The model quota alone is a live reading: the aggregate windows are missing, the per-model figures are not.
    if (modelQuota && modelQuota.length > 0) return { status: modelQuota.some((m) => m.utilization >= 100) && modelQuota.every((m) => m.utilization >= 100) ? "rate-limited" : "live", windows: [], ...perModel, ...(why ? { note: `${why}; only the per-model quota is shown` } : {}), capturedAt };
    return failed(why);
  }
  const notes: string[] = [];
  if (!hasLabel(windows, FIVE_HOUR)) notes.push("Google gave no 5-hour limit figure");
  if (!hasLabel(windows, SEVEN_DAY)) {
    const names = [...offered].sort().map(windowText).join(", ");
    notes.push(`Google gave no weekly limit${names ? ` (its answer names: ${names})` : ""}; only the 5-hour limit is shown`);
  }
  if (unknown.length > 0) notes.push(`Share not given by Google, not used for any decision: ${unknown.join("; ")}`);
  const note = notes.join(". ");
  // No `maxUtilization`: a window limits one family of models only. The reserve and the pick read the windows that apply to the
  // request's model (select.ts `usageForModel`).
  // The status follows the Gemini windows when Google sent them, so a full third-party window does not block Gemini models.
  const gemini = windows.filter((w) => w.model === undefined || w.model === "Gemini");
  const max = Math.max(...(gemini.length > 0 ? gemini : windows).map((w) => w.utilization));
  return { status: max >= 100 ? "rate-limited" : "live", windows, ...perModel, ...(note ? { note } : {}), capturedAt };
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
    const usage = await fetchGeminiUsage(cred, doFetch, now, undefined, logOnce(identity), identity, true);
    // A read where the one quota call was answered ends the trouble of this login: if it breaks again, the line is logged again. A
    // refused call keeps the once-only log. The summary call is the only call, so a reading that is not `unavailable` has no refusal.
    if (usage.status !== "unavailable") logged.delete(identity);
    const extra = creditExtraUsage(state.creditsOf(identity), geminiCreditTypes().length > 0, state.replica);
    return extra && usage.status !== "unavailable" ? { ...usage, extraUsage: extra } : usage;
  };
}
