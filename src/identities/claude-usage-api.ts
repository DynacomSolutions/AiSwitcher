import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isGatewayAccessToken } from "./claude-gateway-entry.ts";
import { GATEWAY_LIMITS_UNAVAILABLE, claudeReadsViaGateway, fetchMemberUsageViaGateway, type ClaudeGatewayUsageDeps } from "./claude-gateway-usage.ts";
import { hasMemberCopy, memberDir, memberStoreEnabled } from "./gateway-members.ts";
import { readProviderGrantCopy } from "./oauth-reconcile.ts";
import { poolStoreDirsFor, refreshIdentityOAuthGrant, type FetchImpl } from "./oauth-refresh.ts";
import type { ExtraUsageInfo, ManualResetInfo, ResetGrant, ResetGrantKind } from "../cli/limits/types.ts";
import type { Identity } from "./types.ts";
import { aisCacheDir } from "../shared/ais-home.ts";
import { loadLastGood, saveLastGood, windowsFromUsageBody } from "../cli/limits/claude-limits.ts";

/**
 * Cheap live limits for one claude account: a single read-only
 * GET /api/oauth/usage with the account's own access token (the same call
 * Claude Code's /usage makes), instead of spawning `claude -p /usage`.
 * Refreshes first, through the shared oauth-refresh write-through, when the
 * access token has expired.
 */

export const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const CLAUDE_USAGE_BETA = "oauth-2025-04-20";
// No `skip_spend=1`: it makes the server omit `extra_usage`, which limits and the pool extra-usage fallback need.
export const CLAUDE_RESETS_URL = `${CLAUDE_USAGE_URL}?cedar_ember=1`;
// shortcut: the server gates the reset grants on a claude-cli UA (otherwise `ineligible_reason: "surface"`); upgrade if it starts checking the version.
export const CLAUDE_RESETS_USER_AGENT = "claude-cli/2.1.296 (external, cli)";
const USAGE_TIMEOUT_MS = 10_000;
const EXPIRY_SKEW_SECONDS = 60;
// Every pool member is read by many processes (daemon, hooks, one ais-usage poller per session); share reads and 429 backoff via cacheDir.
export const FRESH_READ_TTL_MS = 60_000;
const DEFAULT_BACKOFF_SECONDS = 120;
const MAX_BACKOFF_SECONDS = 15 * 60;

export interface UsageWindowReading {
  /** 0-100 */
  utilization: number;
  resetsAt?: string;
}

/** A weekly window that counts for one model only (Anthropic's per-model weekly limits, e.g. Fable). */
export interface ScopedWindowReading extends UsageWindowReading {
  /** The model's display name as the usage endpoint gives it, e.g. "Fable". */
  model: string;
}

export interface MemberUsage {
  status: "live" | "rate-limited" | "unavailable";
  fiveHour?: UsageWindowReading;
  sevenDay?: UsageWindowReading;
  /** Per-model weekly windows. Not in `maxUtilization`: they block requests for their own model only. */
  scoped?: ScopedWindowReading[];
  /** Highest utilisation of the two windows, when at least one is known. */
  maxUtilization?: number;
  extraUsage?: ExtraUsageInfo;
  /** Reset grants (cedar_ember); carried over, marked stale, when a read omitted them. */
  manualReset?: ManualResetInfo;
  /** The plan Anthropic reports for the login now (its profile), so an upgrade shows without a new login. */
  plan?: ClaudePlan;
  error?: string;
  retryAfterSeconds?: number;
  capturedAt: string;
  /** True when carrying forward last-good windows after a usage API 429 backoff. */
  stale?: boolean;
  /** The last raw provider usage body of the member, redacted by `redactUsageBody` (no ids, tokens or emails). Admin and raw views only. */
  providerBody?: unknown;
  /** When `providerBody` was read from the provider. */
  providerBodyAt?: string;
}

/** The login's plan from GET /api/oauth/profile, e.g. type `claude_max`, tier `default_claude_max_20x`. */
export interface ClaudePlan {
  type: string;
  tier?: string;
  checkedAt: string;
  /** The latest profile read failed: this is the last plan read. */
  stale?: boolean;
}

/** Short display label for a profile plan. The tier's multiplier names the
 * Max variant ("Max 20x"). Known types only: an unknown type yields
 * undefined, never a guessed label. */
export function claudePlanLabel(plan: { type: string; tier?: string }): string | undefined {
  const type = plan.type.toLowerCase();
  if (type.includes("max")) {
    const multiplier = /(\d+)x/.exec(plan.tier ?? "");
    return multiplier ? `Max ${multiplier[1]}x` : "Max";
  }
  if (type.includes("enterprise")) return "Enterprise";
  if (type.includes("team")) return "Team";
  if (type.includes("pro")) return "Pro";
  return undefined;
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function window(raw: unknown): UsageWindowReading | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  const utilization = num(rec.utilization);
  if (utilization === undefined) return undefined;
  const resets = rec.resets_at;
  const resetsAt = typeof resets === "string" && Number.isFinite(Date.parse(resets)) ? new Date(resets).toISOString() : undefined;
  return { utilization: Math.min(100, Math.max(0, utilization)), ...(resetsAt ? { resetsAt } : {}) };
}

/** Pure mapping of the `extra_usage` block to an ExtraUsageInfo; undefined when the block is absent. */
export function extraUsageFromBody(body: unknown): ExtraUsageInfo | undefined {
  const block = typeof body === "object" && body !== null ? (body as Record<string, unknown>).extra_usage : undefined;
  if (typeof block !== "object" || block === null) return undefined;
  const rec = block as Record<string, unknown>;
  const enabled = rec.is_enabled === true;
  const limit = num(rec.monthly_limit);
  const used = num(rec.used_credits);
  const raw = num(rec.utilization) ?? (used !== undefined && limit !== undefined && limit > 0 ? (used / limit) * 100 : undefined);
  const usedPercent = raw === undefined ? undefined : Math.min(100, Math.max(0, raw));
  const available = enabled && rec.spend_limit_reached !== true && (usedPercent === undefined || usedPercent < 100);
  return {
    enabled,
    available,
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    label: !enabled ? "extra usage off" : available ? "extra usage" : "out of extra usage",
  };
}

/** A `limits[]` entry as a window reading (`percent`, `resets_at`), or undefined. */
function limitEntry(raw: Record<string, unknown>): UsageWindowReading | undefined {
  return window({ utilization: raw.percent, resets_at: raw.resets_at });
}

/**
 * The per-model weekly windows of a usage body: `limits[]` entries of kind `weekly_scoped` with a model scope, plus
 * older bodies' `seven_day_<model>` fields for models `limits[]` did not name.
 */
export function scopedWindowsFromBody(body: unknown): ScopedWindowReading[] {
  const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const out: ScopedWindowReading[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(rec.limits) ? rec.limits : []) {
    if (typeof raw !== "object" || raw === null) continue;
    const l = raw as Record<string, unknown>;
    if (l.kind !== "weekly_scoped") continue;
    const name = (l.scope as { model?: { display_name?: unknown } } | null | undefined)?.model?.display_name;
    const reading = limitEntry(l);
    if (typeof name !== "string" || name.trim() === "" || !reading) continue;
    out.push({ model: name.trim(), ...reading });
    seen.add(name.trim().toLowerCase());
  }
  for (const [key, value] of Object.entries(rec)) {
    const m = /^seven_day_(.+)$/.exec(key);
    const reading = m ? window(value) : undefined;
    if (!m || !reading || seen.has((m[1] as string).toLowerCase())) continue;
    out.push({ model: m[1] as string, ...reading });
  }
  return out;
}

/**
 * The windows of a usage body. This is the ONE reading rule for every path (direct read, saved last-good copy, `ais
 * limits`). The top-level `five_hour` and `seven_day` fields win; `limits[]` fills a window the top level lacks. When
 * both carry a figure for one window, the top-level figure is the one shown (live rule since #520). Figures clamp to 0..100.
 */
export function usageWindowsFromBody(body: unknown): { fiveHour?: UsageWindowReading; sevenDay?: UsageWindowReading; scoped: ScopedWindowReading[] } {
  const rec = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const limits = (Array.isArray(rec.limits) ? rec.limits : []).filter((l): l is Record<string, unknown> => typeof l === "object" && l !== null);
  const fromLimits = (kind: string) => {
    const entry = limits.find((l) => l.kind === kind);
    return entry ? limitEntry(entry) : undefined;
  };
  const fiveHour = window(rec.five_hour) ?? fromLimits("session");
  const sevenDay = window(rec.seven_day) ?? fromLimits("weekly_all");
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), scoped: scopedWindowsFromBody(body) };
}

/**
 * True when a provider usage body shows no 5-hour session window: `five_hour` is null or missing and `limits[]` has no session
 * entry, while the body does carry a week window (so it is a real usage body, not an empty or foreign one).
 */
export function bodyHasNoSessionLimit(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const found = usageWindowsFromBody(body);
  return found.fiveHour === undefined && found.sevenDay !== undefined;
}

function validateClaudeUsageStructure(body: unknown): { ok: true; rec: Record<string, unknown> } | { ok: false; reason: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, reason: "usage response body is not a JSON object" };
  }
  const rec = body as Record<string, unknown>;
  if ("rate_limits" in rec) {
    const rl = rec.rate_limits;
    if (typeof rl !== "object" || rl === null || Array.isArray(rl) || Object.keys(rl).length === 0) {
      return { ok: false, reason: "usage response carried an empty or malformed rate_limits object" };
    }
    const rlRec = rl as Record<string, unknown>;
    if ("five_hour" in rlRec && rlRec.five_hour !== null && rlRec.five_hour !== undefined && window(rlRec.five_hour) === undefined) {
      return { ok: false, reason: "usage response carried a malformed rate_limits.five_hour window" };
    }
    if ("seven_day" in rlRec && rlRec.seven_day !== null && rlRec.seven_day !== undefined && window(rlRec.seven_day) === undefined) {
      return { ok: false, reason: "usage response carried a malformed rate_limits.seven_day window" };
    }
  }
  if ("five_hour" in rec && rec.five_hour !== null && rec.five_hour !== undefined && window(rec.five_hour) === undefined) {
    return { ok: false, reason: "usage response carried a malformed five_hour window" };
  }
  if ("seven_day" in rec && rec.seven_day !== null && rec.seven_day !== undefined && window(rec.seven_day) === undefined) {
    return { ok: false, reason: "usage response carried a malformed seven_day window" };
  }
  return { ok: true, rec };
}

/**
 * Validates a Claude `/api/oauth/usage` JSON body separately from HTTP 200 envelope success.
 * Rejects non-objects, empty/malformed `rate_limits` objects, malformed non-null `five_hour`/`seven_day`
 * windows, and bodies that carry neither a valid `five_hour` nor a valid `seven_day` utilisation reading.
 */
export function validateClaudeUsageBody(body: unknown): { ok: true } | { ok: false; reason: string } {
  const structured = validateClaudeUsageStructure(body);
  if (!structured.ok) return structured;
  const { fiveHour, sevenDay } = usageWindowsFromBody(body);
  if (fiveHour === undefined && sevenDay === undefined) {
    return { ok: false, reason: "usage response carried no five_hour/seven_day utilisation" };
  }
  return { ok: true };
}

/**
 * True when a Claude `/api/oauth/usage` body is structurally valid (no malformed `rate_limits` or window
 * objects) and carries valid `cedar_ember` reset-credit grants, even when usage windows are null/absent.
 * With `allowEmpty: true` (used when `cedar_ember=1` was explicitly requested), an empty `grants: []` list
 * also counts as a valid reset-credit response.
 */
export function hasValidClaudeResetGrants(
  body: unknown,
  now: number = Date.now(),
  opts: { allowEmpty?: boolean } = {},
): body is { cedar_ember: unknown } {
  const structured = validateClaudeUsageStructure(body);
  if (!structured.ok) return false;
  const cedar = structured.rec.cedar_ember;
  const info = manualResetFromCedarEmber(cedar, now);
  if (!info) return false;
  const grants = info.grants ?? [];
  const rawGrants = (cedar as { grants?: unknown }).grants;
  if (Array.isArray(rawGrants) && rawGrants.length > 0 && grants.length === 0) return false;
  return opts.allowEmpty === true || grants.length > 0;
}

/** Defensive parse of the usage body: unknown/missing/malformed windows are rejected. */
export function parseUsageBody(body: unknown, capturedAt: string = new Date().toISOString()): MemberUsage {
  const valid = validateClaudeUsageBody(body);
  if (!valid.ok) return { status: "unavailable", error: valid.reason, capturedAt };
  const { fiveHour, sevenDay, scoped } = usageWindowsFromBody(body);
  const values = [fiveHour?.utilization, sevenDay?.utilization].filter((v): v is number => v !== undefined);
  const extraUsage = extraUsageFromBody(body);
  return {
    status: "live",
    ...(extraUsage ? { extraUsage } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    ...(scoped.length > 0 ? { scoped } : {}),
    maxUtilization: Math.max(...values),
    capturedAt,
  };
}

export interface FetchUsageDeps extends ClaudeGatewayUsageDeps {
  fetchImpl?: FetchImpl;
  now?: () => number;
  /** Test hook: claude registry listing swap pools. */
  claudeRegistryPath?: string;
  /** Test hook: where the per-member last-good read (shared with `ais limits`) lives. */
  cacheDir?: string;
  /** Never refresh an expired token: report the account unavailable instead. For callers that must not rotate grants (the gateway). */
  noRefresh?: boolean;
  /** Attach the last redacted raw provider body (`providerBody`, `providerBodyAt`) to the answer. Only the gateway usage reading sets it; every other caller gets no body. */
  withProviderBody?: boolean;
  /** Ask the endpoint now, even when another process read it less than a minute ago (the gateway, right after a quota 429). The 429 backoff still applies. */
  fresh?: boolean;
}

function backoffPath(member: Identity, cacheDir: string): string {
  return join(cacheDir, "claude-usage-backoff", `${encodeURIComponent(member.name)}.json`);
}

/** Epoch ms until which the member's usage endpoint must not be called; 0 when not backing off. */
async function backoffUntil(member: Identity, cacheDir: string): Promise<number> {
  try {
    const parsed = JSON.parse(await readFile(backoffPath(member, cacheDir), "utf8")) as { until?: unknown };
    return typeof parsed.until === "number" ? parsed.until : 0;
  } catch {
    return 0;
  }
}

async function recordBackoff(member: Identity, cacheDir: string, nowMs: number, retrySeconds: number | undefined): Promise<number> {
  const seconds = Math.min(MAX_BACKOFF_SECONDS, retrySeconds !== undefined && retrySeconds > 0 ? retrySeconds : DEFAULT_BACKOFF_SECONDS);
  const path = backoffPath(member, cacheDir);
  try {
    await mkdir(join(cacheDir, "claude-usage-backoff"), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ until: nowMs + seconds * 1000, recordedAt: nowMs }));
    await rename(tmp, path);
  } catch {
    // Bookkeeping only; never fail a fetch over it.
  }
  return seconds;
}

export async function clearClaudeUsageBackoff(member: string | Identity, cacheDir: string = aisCacheDir(), newerThanMs?: number): Promise<void> {
  const name = typeof member === "string" ? member : member.name;
  const path = backoffPath({ name } as Identity, cacheDir);
  if (newerThanMs !== undefined) {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as { until?: unknown; recordedAt?: unknown };
      const recordedAt = typeof parsed.recordedAt === "number" && Number.isFinite(parsed.recordedAt) ? parsed.recordedAt : undefined;
      if (recordedAt !== undefined && newerThanMs <= recordedAt) return;
    } catch {
      // Missing or unreadable file: nothing newer to preserve.
    }
  }
  await rm(path, { force: true }).catch(() => {});
}

const clearBackoff = (member: Identity, cacheDir: string) => clearClaudeUsageBackoff(member, cacheDir);

// Redaction of a raw provider body before it is stored or shown. This is an ALLOWLIST: a value stays only where the usage schema
// names its key, and only when it fits that key's shape (a number, a flag, an ISO time or a strict label). Every other value becomes
// "REDACTED", and an unknown key keeps only null. A key that names an identity or a credential (any case, camelCase or snake_case)
// takes its whole subtree with it. Key names stay only as short lowercase snake_case.
const REDACTED = "REDACTED";
const BODY_MAX_BYTES = 32_768;
const MAX_DEPTH = 8;
const MAX_ITEMS = 50;
const SENSITIVE_WORDS = new Set([
  "id", "ids", "uuid", "guid", "account", "accounts", "org", "orgs", "organization", "organisation", "user", "users", "username", "email", "mail",
  "token", "tokens", "secret", "key", "keys", "bearer", "auth", "authorization", "password", "passwd", "cookie", "session", "device", "credential",
  "credentials", "grant", "name", "fullname", "phone", "address", "url", "uri", "link", "href", "jwt", "signature",
]);

/** The words of a key: `apiKey`, `API_KEY` and `api-key` all give `api`, `key`. */
function keyWords(key: string): string[] {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
const isSensitiveKey = (key: string): boolean => keyWords(key).some((w) => SENSITIVE_WORDS.has(w));

// Each shape names what one key may hold. A value that does not fit its shape becomes "REDACTED". A key with no shape keeps only null.
type Shape = "num" | "pct" | "index" | "bool" | "time" | "kind" | "label" | "display" | { obj: Record<string, Shape> } | { arr: Shape };
const WINDOW: Shape = { obj: { utilization: "num", resets_at: "time" } };
const GRANT: Shape = { obj: { label: "label", kind: "kind", resets_left: "num", usable_now: "bool", paused: "bool", ends_at: "time" } };
/** The top level of a usage body. `seven_day_<model>` windows are added by `redactValue`. */
const SHAPE: Record<string, Shape> = {
  five_hour: WINDOW,
  seven_day: WINDOW,
  limits: { arr: { obj: { kind: "kind", group: "kind", percent: "num", resets_at: "time", is_active: "bool", scope: { obj: { model: { obj: { display_name: "display" } }, surface: "kind" } } } } },
  extra_usage: { obj: { is_enabled: "bool", monthly_limit: "num", used_credits: "num", utilization: "num", spend_limit_reached: "bool", disabled_reason: "kind", currency: "kind" } },
  // The weekly breakdown: numbers, times and short labels only. `key` and `display_name` keep their strict label shapes.
  seven_day_breakdown: { obj: { as_of: "time", window_started_at: "time", rows: { arr: { obj: { key: "kind", display_name: "display", percent: "pct", percent_of_limit: "pct" } } } } },
  weekly_scoped_shares: { arr: { obj: { limit_index: "index", used_percent_of_weekly: "pct", allowance_percent_of_weekly: "pct" } } },
  cedar_ember: { obj: { eligible: "bool", ineligible_reason: "kind", at_limit: "bool", exhausted: { arr: GRANT }, grants: { arr: GRANT }, weekly_resets_at: "time", cooldown_until: "time" } },
};
const SCOPED_WINDOW_KEY = /^seven_day_[a-z0-9_]+$/;
// A time has at most 9 fraction digits, so a digit string cannot ride in it. Times are accepted at "time" keys only.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;
const KIND = /^[a-z][a-z0-9_]{0,40}$/;
const LABEL = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const DISPLAY = /^[A-Za-z0-9 .]{1,30}$/;

/** True when a word could be an identifier or a token: long and mixed letters and digits, long hex, or capitals inside the word. */
function tokenShapedWord(word: string): boolean {
  if (word.length > 12 && /[A-Za-z]/.test(word) && /\d/.test(word)) return true;
  if (word.length >= 8 && /^[0-9a-f]+$/i.test(word)) return true;
  return /[a-z][A-Z]/.test(word);
}
const wordsOf = (text: string): string[] => text.split(/[^A-Za-z0-9]+/).filter(Boolean);

function labelOk(shape: "kind" | "label" | "display", value: string): boolean {
  if (shape === "kind" && !KIND.test(value)) return false;
  if (shape === "label" && (value.length > 40 || !LABEL.test(value))) return false;
  if (shape === "display" && !DISPLAY.test(value)) return false;
  const words = wordsOf(value);
  if (words.length === 0 || words.some(tokenShapedWord)) return false;
  // A kind never has a number as a word ("rt_short_99"); a grant label may ("full-reset-2611").
  return shape !== "kind" || !words.some((w) => /^\d+$/.test(w));
}

function redactScalar(value: unknown, shape: Shape | undefined): unknown {
  if (value === null) return null; // a missing window stays missing
  if (typeof shape !== "string") return REDACTED; // an unknown key keeps nothing but null
  if (shape === "bool") return typeof value === "boolean" ? value : REDACTED;
  // The bounded shapes of the weekly breakdown: a real JSON number in range, never a numeric string.
  if (shape === "pct") return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1000 ? value : REDACTED;
  if (shape === "index") return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 49 ? value : REDACTED;
  if (shape === "num") {
    if (typeof value === "number") return Number.isFinite(value) ? value : REDACTED;
    return typeof value === "string" && /^-?\d{1,9}(\.\d{1,9})?$/.test(value) ? Number(value) : REDACTED;
  }
  if (typeof value !== "string") return REDACTED;
  if (shape === "time") return ISO_TIME.test(value) && Number.isFinite(Date.parse(value)) ? value : REDACTED;
  return labelOk(shape, value) ? value : REDACTED;
}

/** A key stays only as lowercase snake_case with short words that end in at most 2 digits; anything else (an email, a token) is replaced. */
function safeKey(key: string): string {
  return key.length <= 40 && /^[a-z]{1,12}\d{0,2}(_[a-z]{1,12}\d{0,2})*$/.test(key) ? key : REDACTED;
}

function redactValue(value: unknown, shape: Shape | undefined, depth: number): unknown {
  if (value === null || typeof value !== "object") return redactScalar(value, shape);
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) {
    const item = shape !== undefined && typeof shape === "object" && "arr" in shape ? shape.arr : undefined;
    return value.slice(0, MAX_ITEMS).map((v) => redactValue(v, item, depth + 1));
  }
  const fields = shape !== undefined && typeof shape === "object" && "obj" in shape ? shape.obj : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    const known = fields?.[key] ?? (fields === SHAPE && SCOPED_WINDOW_KEY.test(key) ? WINDOW : undefined);
    // An unknown key that names an identity or a credential takes its whole subtree with it (null stays null).
    out[safeKey(key)] = known === undefined && isSensitiveKey(key) ? (v === null ? null : REDACTED) : redactValue(v, known, depth + 1);
  }
  return out;
}

/**
 * A raw provider usage body that is safe to keep. Only the usage schema survives: window figures and reset times, `limits[]`
 * kinds, groups and model display names, the weekly breakdown rows and scoped shares (numbers, times and short labels), extra-usage
 * figures and flags, and reset-grant labels and counts. Every other value
 * (ids, tokens, emails, links, names, numbers at unknown keys) becomes "REDACTED", and a key that names an identity or credential
 * loses its whole subtree.
 * Undefined when the body is not an object or is larger than 32 KB (bytes).
 */
export function redactUsageBody(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const redacted = redactValue(body, { obj: SHAPE }, 0);
  return Buffer.byteLength(JSON.stringify(redacted), "utf8") > BODY_MAX_BYTES ? undefined : redacted;
}

function providerBodyPath(member: Identity, cacheDir: string): string {
  return join(cacheDir, "claude-usage-body", `${encodeURIComponent(member.name)}.json`);
}

/** Keeps the redacted raw body next to the saved copy (same cache directory), so every gateway read of this member can serve it. */
async function saveProviderBody(member: Identity, cacheDir: string, body: unknown, at: string): Promise<void> {
  const redacted = redactUsageBody(body);
  if (redacted === undefined) return;
  const path = providerBodyPath(member, cacheDir);
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await mkdir(join(cacheDir, "claude-usage-body"), { recursive: true, mode: 0o700 });
    await writeFile(tmp, JSON.stringify({ at, body: redacted }), { mode: 0o600 });
    await rename(tmp, path);
  } catch {
    // Diagnostics only; never fail a fetch over it.
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** The stored body, redacted again on the way out so a file written by an older or hand-edited copy cannot leak. */
async function loadProviderBody(member: Identity, cacheDir: string): Promise<{ body: unknown; at: string } | undefined> {
  try {
    const parsed = JSON.parse(await readFile(providerBodyPath(member, cacheDir), "utf8")) as { at?: unknown; body?: unknown };
    const body = redactUsageBody(parsed.body);
    return body !== undefined && typeof parsed.at === "string" && Number.isFinite(Date.parse(parsed.at)) ? { body, at: new Date(parsed.at).toISOString() } : undefined;
  } catch {
    return undefined;
  }
}

/** Rebuilds a live MemberUsage from the shared last-good read (session, week and per-model week windows); undefined when it holds neither session nor week. */
function usageFromLastGood(last: Awaited<ReturnType<typeof loadLastGood>>): MemberUsage | undefined {
  if (!last?.capturedAt) return undefined;
  const reading = (label: string): UsageWindowReading | undefined => {
    const w = last.windows.find((x) => x.label === label);
    return w ? { utilization: Math.min(100, Math.max(0, w.usedPercent)), ...(w.resetsAtMs !== undefined ? { resetsAt: new Date(w.resetsAtMs).toISOString() } : {}) } : undefined;
  };
  const fiveHour = reading("session (5h)");
  const sevenDay = reading("week (all)");
  const scoped: ScopedWindowReading[] = last.windows.flatMap((w) =>
    w.model ? [{ model: w.model, utilization: Math.min(100, Math.max(0, w.usedPercent)), ...(w.resetsAtMs !== undefined ? { resetsAt: new Date(w.resetsAtMs).toISOString() } : {}) }] : [],
  );
  const values = [fiveHour?.utilization, sevenDay?.utilization].filter((v): v is number => v !== undefined);
  if (values.length === 0) return undefined;
  return {
    status: "live",
    ...(last.extraUsage ? { extraUsage: last.extraUsage } : {}),
    ...(last.manualReset ? { manualReset: last.manualReset } : {}),
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    ...(scoped.length > 0 ? { scoped } : {}),
    maxUtilization: Math.max(...values),
    capturedAt: last.capturedAt,
  };
}

/** A last-good live read younger than the TTL, shared across processes. */
export async function freshLastGood(member: Identity, cacheDir: string, nowMs: number) {
  const last = await loadLastGood(member, cacheDir);
  const captured = Date.parse(last?.capturedAt ?? "");
  const age = nowMs - captured;
  if (!(last?.status === "live" && age >= 0 && age < FRESH_READ_TTL_MS)) return undefined;
  if (last.windows.some((w) => w.usedPercent > 0 && w.resetsAtMs !== undefined && w.resetsAtMs <= nowMs && captured < w.resetsAtMs)) return undefined;
  return last;
}

/** Freshest stored access token for the account (member store or, while
 * active, the pool store), refreshed first when expired. */
export async function usableAccessToken(member: Identity, deps: FetchUsageDeps): Promise<{ token?: string; error?: string }> {
  const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  // Routed through the gateway (its login moved into the gateway member store): read the store copy, never refresh it here
  // (the gateway renews it; a refresh here would spend its single-use refresh token). The gateway process itself already
  // reads the store through the registry (memberStoreEnabled).
  const viaStore = !memberStoreEnabled() && hasMemberCopy("claude", member.name);
  const dirs = [member.configDir, ...(viaStore ? [memberDir("claude", member.name)] : []), ...(await poolStoreDirsFor(member, deps.claudeRegistryPath))];
  const read = async () => {
    let best: { access_token: string; expires_at?: number } | undefined;
    for (const dir of dirs) {
      const copy = await readProviderGrantCopy("claude", dir);
      // A folder routed through the gateway holds the gateway app token: it is no login and must never reach Anthropic.
      if (copy && isGatewayAccessToken(copy.grant.access_token)) continue;
      if (copy && (!best || (copy.grant.expires_at ?? -1) > (best.expires_at ?? -1))) best = copy.grant;
    }
    return best;
  };
  let grant = await read();
  if (!grant) return { error: "no Claude login stored for this account (a folder routed through the AIS gateway holds none)" };
  const expired = (g: { expires_at?: number }) => g.expires_at !== undefined && g.expires_at - EXPIRY_SKEW_SECONDS <= nowSeconds;
  if (expired(grant) && deps.noRefresh) return { error: "token expired; refresh is disabled for this poll" };
  if (expired(grant) && viaStore) return { error: "the gateway member store copy of this login is expired; the AIS gateway renews it (is the gateway running?)" };
  if (expired(grant)) {
    // Not forced first: under the lock a fresher non-expired grant (rotated by someone else) is kept, not re-rotated.
    // If that skipped (lock busy, or the freshest copy was not a native store) and the stores are still expired, force.
    for (const force of [false, true]) {
      const result = await refreshIdentityOAuthGrant("claude", member, {
        ...(force ? { force: true } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.claudeRegistryPath ? { claudeRegistryPath: deps.claudeRegistryPath } : {}),
      }).catch((err: unknown) => ({ outcome: "failed" as const, detail: err instanceof Error ? err.message : String(err) }));
      if (result.outcome !== "refreshed" && result.outcome !== "skipped-fresh") return { error: `token expired and refresh failed: ${result.detail}` };
      grant = await read();
      if (!grant) return { error: "no Claude login stored for this account" };
      if (!expired(grant)) break;
      if (force) return { error: "token expired and refresh failed: stores still hold an expired grant" };
    }
  }
  return { token: grant.access_token };
}

/** The one shared GET: bearer token plus the beta header, optionally the claude-cli UA the reset grants need. */
function getUsage(token: string, url: string, deps: FetchUsageDeps, cliUserAgent = false): Promise<Response> {
  return (deps.fetchImpl ?? fetch)(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": CLAUDE_USAGE_BETA,
      ...(cliUserAgent ? { "User-Agent": CLAUDE_RESETS_USER_AGENT } : {}),
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
  });
}

const CLAUDE_PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
/** How often the plan is read again: a plan changes rarely, but an upgrade must show without a new login. */
export const PLAN_TTL_MS = 60 * 60_000;

function planPath(member: Identity, cacheDir: string): string {
  return join(cacheDir, "claude-plan", `${encodeURIComponent(member.name)}.json`);
}

async function loadPlan(member: Identity, cacheDir: string): Promise<ClaudePlan | undefined> {
  try {
    const p = JSON.parse(await readFile(planPath(member, cacheDir), "utf8")) as Partial<ClaudePlan>;
    if (typeof p.type !== "string" || typeof p.checkedAt !== "string") return undefined;
    return { type: p.type, ...(typeof p.tier === "string" ? { tier: p.tier } : {}), checkedAt: p.checkedAt, ...(p.stale ? { stale: true } : {}) };
  } catch {
    return undefined;
  }
}

async function savePlan(member: Identity, plan: ClaudePlan, cacheDir: string): Promise<void> {
  const path = planPath(member, cacheDir);
  try {
    await mkdir(join(cacheDir, "claude-plan"), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(plan));
    await rename(tmp, path);
  } catch {
    // Bookkeeping only; never fail a usage read over it.
  }
}

/** The plan from the profile, read again once the last read is older than PLAN_TTL_MS. A failed read keeps the last plan, marked stale. */
async function currentPlan(member: Identity, token: string, deps: FetchUsageDeps, cacheDir: string, nowMs: number): Promise<ClaudePlan | undefined> {
  const last = await loadPlan(member, cacheDir);
  if (last && nowMs - Date.parse(last.checkedAt) < PLAN_TTL_MS) return last;
  const triedAt = await loadPlanTry(member, cacheDir);
  // A failed read is not tried again at every usage poll; the last plan stands, marked stale.
  if (last && nowMs - triedAt < PLAN_RETRY_MS) return { ...last, stale: true };
  try {
    const res = await getUsage(token, CLAUDE_PROFILE_URL, deps);
    if (res.ok) {
      const org = ((await res.json().catch(() => undefined)) as { organization?: { organization_type?: unknown; rate_limit_tier?: unknown } } | undefined)?.organization;
      if (typeof org?.organization_type === "string" && org.organization_type !== "") {
        const plan: ClaudePlan = { type: org.organization_type, ...(typeof org.rate_limit_tier === "string" && org.rate_limit_tier ? { tier: org.rate_limit_tier } : {}), checkedAt: new Date(nowMs).toISOString() };
        await savePlan(member, plan, cacheDir);
        return plan;
      }
    } else await res.body?.cancel().catch(() => undefined);
  } catch {
    // fall through: keep the last plan
  }
  await savePlanTry(member, nowMs, cacheDir);
  return last ? { ...last, stale: true } : undefined;
}

const PLAN_RETRY_MS = 5 * 60_000;
const planTryPath = (member: Identity, cacheDir: string): string => `${planPath(member, cacheDir)}.tried`;
async function loadPlanTry(member: Identity, cacheDir: string): Promise<number> {
  const n = Number(await readFile(planTryPath(member, cacheDir), "utf8").catch(() => ""));
  return Number.isFinite(n) ? n : 0;
}
async function savePlanTry(member: Identity, nowMs: number, cacheDir: string): Promise<void> {
  try {
    await mkdir(join(cacheDir, "claude-plan"), { recursive: true });
    await writeFile(planTryPath(member, cacheDir), String(nowMs));
  } catch {
    // Bookkeeping only.
  }
}

/** Plan display label for one account, from the shared plan reader above.
 * Reuses its hourly profile cache and failure backoff: a fresh cached plan
 * answers with no network call, and no new endpoint is added. Undefined
 * when no login or no plan is readable. */
export async function claudePlanLabelFor(member: Identity, deps: FetchUsageDeps = {}, cacheDir?: string): Promise<string | undefined> {
  const dir = cacheDir ?? deps.cacheDir ?? aisCacheDir();
  const { token } = await usableAccessToken(member, deps);
  if (!token) return undefined;
  const plan = await currentPlan(member, token, deps, dir, deps.now?.() ?? Date.now());
  return plan ? claudePlanLabel(plan) : undefined;
}

/** Raw usage body including the `cedar_ember` reset grants, from one request; `error` on ANY failure (never throws). */
export async function fetchUsageBodyWithResets(
  member: Identity,
  deps: FetchUsageDeps = {},
): Promise<{ body?: unknown; error?: string; status?: number }> {
  // A login the gateway holds is read through the gateway only (claude-gateway-usage.ts): never a second poll of Anthropic.
  if (claudeReadsViaGateway(member, deps.memberRoot)) return { error: `${GATEWAY_LIMITS_UNAVAILABLE}: the gateway holds this login; its raw usage body is not read from this host` };
  try {
    const cacheDir = deps.cacheDir ?? aisCacheDir();
    const nowMs = deps.now?.() ?? Date.now();
    if ((await backoffUntil(member, cacheDir)) > nowMs) return { error: "usage endpoint answered HTTP 429", status: 429 };
    const { token, error } = await usableAccessToken(member, deps);
    if (!token) return { error: error ?? "no token" };
    const response = await getUsage(token, CLAUDE_RESETS_URL, deps, true);
    if (response.status === 429) await recordBackoff(member, cacheDir, nowMs, num(response.headers.get("retry-after")));
    if (!response.ok) return { error: `usage endpoint answered HTTP ${response.status}`, status: response.status };
    const body = await response.json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return { error: "usage response body is not a JSON object", status: response.status };
    }
    await clearBackoff(member, cacheDir);
    return { body };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

// Extra usage is a monthly balance and changes slowly, so a read up to 6 hours old still decides well.
const EXTRA_USAGE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** Live reads refresh the shared last-good file; rate-limited/failed reads inherit its fresh-enough extra usage, marked stale. */
export async function fetchMemberUsage(member: Identity, deps: FetchUsageDeps = {}): Promise<MemberUsage> {
  // A login the gateway holds: the gateway read is the only source (it polls Anthropic itself; a second poll draws a 429).
  if (claudeReadsViaGateway(member, deps.memberRoot)) return fetchMemberUsageViaGateway(member, deps);
  const cacheDir = deps.cacheDir ?? aisCacheDir();
  const usage = await fetchMemberUsageRead(member, deps, cacheDir);
  // Only the gateway reading asks for the body. It then rides on every answer (a saved copy, a 429 and a failed read included).
  if (deps.withProviderBody !== true) return usage;
  const stored = await loadProviderBody(member, cacheDir);
  return stored ? { ...usage, providerBody: stored.body, providerBodyAt: stored.at } : usage;
}

async function fetchMemberUsageRead(member: Identity, deps: FetchUsageDeps, cacheDir: string): Promise<MemberUsage> {
  const read = await readMemberUsage(member, deps, cacheDir);
  const cachedPlan = read.plan ? undefined : await loadPlan(member, cacheDir);
  const usage = cachedPlan ? { ...read, plan: cachedPlan } : read;
  if (usage.status === "live") return usage;
  const last = await loadLastGood(member, cacheDir);
  const nowMs = deps.now?.() ?? Date.now();
  const age = nowMs - Date.parse(last?.capturedAt ?? "");
  if (!last?.extraUsage || !(age <= EXTRA_USAGE_MAX_AGE_MS)) return usage;
  return { ...usage, extraUsage: { ...last.extraUsage, stale: true, capturedAt: last.capturedAt } };
}

async function readMemberUsage(member: Identity, deps: FetchUsageDeps, cacheDir: string): Promise<MemberUsage> {
  const nowMs = deps.now?.() ?? Date.now();
  const capturedAt = new Date(nowMs).toISOString();
  const fresh = deps.fresh ? undefined : usageFromLastGood(await freshLastGood(member, cacheDir, nowMs));
  if (fresh) return fresh;
  const until = await backoffUntil(member, cacheDir);
  if (until > nowMs) {
    const last = usageFromLastGood(await loadLastGood(member, cacheDir));
    // Preserve last.capturedAt on carried-forward windows so old readings never pose as newer than a shared read.
    // extraUsage is left out: fetchMemberUsage re-adds it with its 6h age rule.
    const { status: _live, error: _e, extraUsage: _x, ...data } = last ?? { status: "live" as const, capturedAt };
    return { ...data, status: "rate-limited", stale: true, error: "usage endpoint answered HTTP 429", retryAfterSeconds: Math.ceil((until - nowMs) / 1000) };
  }
  const { token, error } = await usableAccessToken(member, deps);
  if (!token) return { status: "unavailable", error: error ?? "no token", capturedAt };
  let response: Response;
  try {
    // With cedar_ember (and the claude-cli UA it needs): the reset grants ride on the same read, so the gateway poll shows them.
    response = await getUsage(token, CLAUDE_RESETS_URL, deps, true);
  } catch (err) {
    return { status: "unavailable", error: `usage endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`, capturedAt };
  }
  if (response.status === 429) {
    const retry = num(response.headers.get("retry-after"));
    await recordBackoff(member, cacheDir, nowMs, retry);
    const last = usageFromLastGood(await loadLastGood(member, cacheDir));
    // Preserve last.capturedAt on carried-forward windows so old readings never pose as newer than a shared read.
    // extraUsage is left out: fetchMemberUsage re-adds it with its 6h age rule.
    const { status: _live, error: _e, extraUsage: _x, ...data } = last ?? { status: "live" as const, capturedAt };
    return { ...data, status: "rate-limited", stale: true, error: "usage endpoint answered HTTP 429", ...(retry !== undefined ? { retryAfterSeconds: retry } : {}) };
  }
  if (!response.ok) return { status: "unavailable", error: `usage endpoint answered HTTP ${response.status}`, capturedAt };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { status: "unavailable", error: "usage endpoint returned non-JSON", capturedAt };
  }
  const usage = parseUsageBody(body, capturedAt);
  if (usage.status === "live") {
    await clearBackoff(member, cacheDir);
    await saveProviderBody(member, cacheDir, body, capturedAt);
    // Keep ais limits' extra fields (overage); replace what this read knows. Anthropic sends cedar_ember only near a limit:
    // without it the last seen grant list stays, marked stale.
    const { extraUsage: _old, manualReset: prevReset, ...prev } = (await loadLastGood(member, cacheDir)) ?? { toolName: "claude" as const };
    const manualReset = manualResetFromCedarEmber((body as { cedar_ember?: unknown } | null)?.cedar_ember, nowMs) ?? carriedManualReset(prevReset, nowMs);
    const plan = await currentPlan(member, token, deps, cacheDir, nowMs);
    const planLabel = plan ? claudePlanLabel(plan) : undefined;
    // The shared last-good read carries the plan label too, so `ais limits` serves it from its fresh-cache path.
    await saveLastGood(member, { ...prev, toolName: "claude", identity: member, windows: windowsFromUsageBody(body), status: "live", capturedAt, ...(usage.extraUsage ? { extraUsage: usage.extraUsage } : {}), ...(manualReset ? { manualReset } : {}), ...(planLabel ? { plan: planLabel } : {}) }, cacheDir);
    return { ...usage, ...(manualReset ? { manualReset } : {}), ...(plan ? { plan } : {}) };
  }
  return usage;
}

/** Full, Fable-only or other, read from the grant's id and label (e.g. `full-reset-2611`, `launch-2610-fable`). */
export function resetGrantKind(id: string, label?: string): ResetGrantKind {
  const text = `${id} ${label ?? ""}`;
  if (/fable/i.test(text)) return "fable";
  if (/full/i.test(text)) return "full";
  return "other";
}

function isoOf(v: unknown): string | undefined {
  const ms = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function parseGrant(raw: unknown, now: number, exhausted: boolean): ResetGrant | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const g = raw as Record<string, unknown>;
  const id = typeof g.id === "string" && g.id ? g.id : undefined;
  if (!id) return undefined;
  const label = typeof g.label === "string" && g.label ? g.label : undefined;
  const resetsLeft = exhausted ? 0 : Math.max(0, num(g.resets_left) ?? 0);
  const paused = g.paused === true;
  const endsAt = isoOf(g.ends_at);
  const ended = endsAt !== undefined && Date.parse(endsAt) <= now;
  const usableNow = typeof g.usable_now === "boolean" ? g.usable_now && resetsLeft > 0 && !ended : resetsLeft > 0 && !paused && !ended;
  return { id, ...(label ? { label } : {}), kind: resetGrantKind(id, label), resetsLeft, usableNow, paused, ...(endsAt ? { endsAt } : {}) };
}

/**
 * Pure mapping from the `cedar_ember` block of the usage body (what Claude
 * Code's /limit-reset reads) to a ManualResetInfo carrying EVERY grant
 * (`grants[]` plus `exhausted[]`, full and Fable-only alike). `availableCount`
 * sums `resets_left` over grants usable now; the first usable grant names the
 * label and expiry. A missing or malformed block yields undefined; a block
 * with no grants yields an empty list (a real "none").
 */
export function manualResetFromCedarEmber(block: unknown, now: number = Date.now()): ManualResetInfo | undefined {
  if (typeof block !== "object" || block === null || Array.isArray(block)) return undefined;
  const rec = block as Record<string, unknown>;
  const grants: ResetGrant[] = [];
  const seen = new Set<string>();
  const add = (list: unknown, exhausted: boolean) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      const g = parseGrant(raw, now, exhausted);
      if (g && !seen.has(g.id)) {
        seen.add(g.id);
        grants.push(g);
      }
    }
  };
  add(rec.grants, false);
  add(rec.exhausted, true);
  if (!Array.isArray(rec.grants) && grants.length === 0) return undefined;
  const ineligible = rec.eligible === false;
  if (ineligible) for (const g of grants) g.usableNow = false;
  const usable = grants.filter((g) => g.usableNow);
  const count = usable.reduce((sum, g) => sum + g.resetsLeft, 0);
  const first = usable[0];
  const expiresAt =
    first?.endsAt !== undefined
      ? new Date(first.endsAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
      : undefined;
  const cooldownUntil = isoOf(rec.cooldown_until);
  return {
    availableCount: count,
    ...(first?.label ? { label: first.label } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    grants,
    ...(cooldownUntil && Date.parse(cooldownUntil) > now ? { cooldownUntil } : {}),
    grantsCapturedAt: new Date(now).toISOString(),
  };
}

/**
 * The grant list to keep when a read omitted `cedar_ember` (Anthropic sends it
 * only near a limit): the last seen list, marked stale, with ended grants
 * dropped and nothing counted as available (it cannot be confirmed).
 */
export function carriedManualReset(last: ManualResetInfo | undefined, now: number = Date.now()): ManualResetInfo | undefined {
  if (!last?.grants) return undefined;
  const grants = last.grants.filter((g) => g.endsAt === undefined || Date.parse(g.endsAt) > now);
  if (grants.length === 0) return undefined;
  // The label and expiry describe a usable grant of the old read; neither is confirmed now.
  const { cooldownUntil, label: _label, expiresAt: _expires, ...rest } = last;
  return { ...rest, availableCount: 0, grants, stale: true, ...(cooldownUntil && Date.parse(cooldownUntil) > now ? { cooldownUntil } : {}) };
}

/** Spendable usage-limit reset grants for one account; undefined on none or on ANY failure (never throws). */
export async function fetchMemberResets(member: Identity, deps: FetchUsageDeps = {}): Promise<ManualResetInfo | undefined> {
  const { body } = await fetchUsageBodyWithResets(member, deps);
  return manualResetFromCedarEmber((body as { cedar_ember?: unknown } | null)?.cedar_ember, deps.now?.() ?? Date.now());
}
