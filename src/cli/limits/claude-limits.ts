import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { aisCacheDir } from "../../shared/ais-home.ts";
import type { Identity } from "../../identities/types.ts";
import { FRESH_READ_TTL_MS, freshLastGood, fetchUsageBodyWithResets, manualResetFromCedarEmber, carriedManualReset, fetchMemberResets, extraUsageFromBody, claudePlanLabelFor, usageWindowsFromBody, validateClaudeUsageBody } from "../../identities/claude-usage-api.ts";
import { claudeReadsViaGateway, fetchClaudeLimitsViaGateway, type ClaudeGatewayUsageDeps } from "../../identities/claude-gateway-usage.ts";
import { reconcileOnceForFetch } from "../../identities/oauth-refresh.ts";
import { spawnCapturedBounded } from "../../shared/exec.ts";
import { AIS_LIMITS_PROBE_ENV, isLimitsProbe } from "../../shared/limits-probe.ts";
import { resolveRealBinary } from "../../shared/resolve-binary.ts";
import { acquireProbeLock, type ProbeLockDeps } from "./probe-lock.ts";
import { categorizeByLabel } from "./bucket.ts";
import type { LimitWindow, OverageInfo, FetchedLimitResult, ResetGrantKind } from "./types.ts";
import { formatResetLabel } from "../../shared/limit-times.ts";

const AUTH_STATUS_TIMEOUT_MS = 10_000;
// Was 30s — bumped after real hangs at 30s turned out to just need more time
// (2026-07-20), not a genuinely stuck process; 90s gives `claude -p "/usage"`
// enough room before this gives up and reports it as hung.
const USAGE_TIMEOUT_MS = 90_000;
/** After a failed spawn probe, the same identity is not probed again for this long. */
export const PROBE_BACKOFF_MS = 10 * 60_000;
const LOCK_STALE_AFTER_MS = USAGE_TIMEOUT_MS + AUTH_STATUS_TIMEOUT_MS + 30_000;
/** `--safe-mode` drops plugins, hooks and MCP servers (so the probe cannot start another `ais limits`) but keeps OAuth. */
export const USAGE_PROBE_ARGS = ["-p", "/usage", "--no-session-persistence", "--safe-mode", "--strict-mcp-config"];

// "Current session: 25% used · resets Jul 15 at 2pm (Asia/Bangkok)"
// "Current week (all models): 30% used · resets Jul 18 at 8am (Asia/Bangkok)"
// "Current week (Fable): 0% used"
const USAGE_LINE = /^Current (.+?):\s*(\d+)%\s*used(?:\s*·\s*resets\s+(.+))?$/;

/** Spawn the real binary with the full inherited environment, only
 * overriding CLAUDE_CONFIG_DIR — NOT a stripped/empty env. Confirmed the
 * hard way: an `env -i`-style stripped environment breaks credential/keychain
 * resolution even for an identity that is unambiguously, actively logged in
 * — every one of identity-a/personal/work falsely reported
 * loggedIn:false until the full environment was preserved instead. Thin
 * wrapper over shared/exec.ts's spawnCapturedBounded (shared with
 * doctor/claude-doctor.ts, which needs the exact same shape). */
async function runReal(
  binaryPath: string,
  args: string[],
  identity: Identity,
  timeoutMs: number,
): Promise<{ stdout: string; exitCode: number; timedOut: boolean }> {
  return spawnCapturedBounded(binaryPath, args, { CLAUDE_CONFIG_DIR: identity.configDir, [AIS_LIMITS_PROBE_ENV]: "1" }, timeoutMs);
}

function normalizeLabel(raw: string): string {
  if (raw === "session") return "session (5h)";
  if (raw === "week (all models)") return "week (all)";
  return raw;
}

function parseUsageWindows(stdout: string): LimitWindow[] {
  const windows: LimitWindow[] = [];
  for (const line of stdout.split("\n")) {
    const match = USAGE_LINE.exec(line.trim());
    if (!match) continue;
    const [, rawLabel, pct, resets] = match;
    windows.push({
      label: normalizeLabel(rawLabel!),
      category: categorizeByLabel(rawLabel!),
      usedPercent: Number(pct),
      resetsAt: resets,
    });
  }
  return windows;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function humanReset(iso: unknown): { resetsAt?: string; resetsAtMs?: number } {
  const ms = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(ms)) return {};
  const resetsAt = formatResetLabel(ms);
  return { resetsAt, resetsAtMs: ms };
}

/**
 * Windows from the `GET /api/oauth/usage` body. The session, week and per-model week windows come from the one shared
 * reading rule (`usageWindowsFromBody`: top-level `five_hour`/`seven_day` first, `limits[]` as fallback, clamped to
 * 0..100), so the saved last-good copy always equals the direct read. Other `limits[]` kinds (and scoped entries that
 * name no model) follow as extra windows.
 */
export function windowsFromUsageBody(body: unknown): LimitWindow[] {
  const rec = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const make = (rawLabel: string, label: string, pct: unknown, resets: unknown, model?: string): LimitWindow[] =>
    typeof pct === "number" && Number.isFinite(pct)
      ? [{ label, category: categorizeByLabel(rawLabel), usedPercent: Math.min(100, Math.max(0, pct)), ...humanReset(resets), ...(model ? { model } : {}) }]
      : [];
  const { fiveHour, sevenDay, scoped } = usageWindowsFromBody(body);
  const core = [
    ...(fiveHour ? make("session", "session (5h)", fiveHour.utilization, fiveHour.resetsAt) : []),
    ...(sevenDay ? make("week", "week (all)", sevenDay.utilization, sevenDay.resetsAt) : []),
    ...scoped.flatMap((w) => make("week", `week (${w.model})`, w.utilization, w.resetsAt, w.model)),
  ];
  const extras = (Array.isArray(rec.limits) ? rec.limits : []).flatMap((raw: unknown) => {
    const l = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    const kind = str(l.kind) ?? "other";
    if (kind === "session" || kind === "weekly_all") return [];
    const model = (l.scope as { model?: { display_name?: unknown } } | null)?.model?.display_name;
    if (kind === "weekly_scoped" && str(model)?.trim()) return [];
    const surface = (l.scope as { surface?: unknown } | null)?.surface;
    const label = kind === "weekly_scoped" ? `week (${str(surface) ?? "scoped"})` : kind;
    return make(kind.startsWith("weekly") ? "week" : kind, label, l.percent, l.resets_at);
  });
  return [...core, ...extras];
}

/**
 * The windows after a reset is spent: the cleared ones at 0% with no reset time (a new window starts on next use).
 * `cleared` holds the reset response's limit kinds (`session`, `weekly_all`, `weekly_scoped`, or a model name);
 * when it names nothing recognisable, the grant kind decides: a full reset clears every window, a Fable reset the
 * Fable weekly window. Used so a spent reset shows at once, even while the usage read is rate-limited.
 */
export function clearSpentWindows(windows: LimitWindow[], cleared: string[], grantKind: ResetGrantKind | undefined): LimitWindow[] {
  const kinds = cleared.map((c) => c.toLowerCase());
  const matches = (w: LimitWindow): boolean =>
    kinds.some((k) =>
      (k.includes("session") || k.includes("five_hour")) ? w.category === "session"
      : k === "weekly_all" || k === "seven_day" || k === "weekly" ? w.label === "week (all)"
      : k.includes("scoped") ? w.model !== undefined
      : w.model !== undefined && k.includes(w.model.toLowerCase()),
    );
  const clears = windows.some(matches) ? matches : grantKind === "full" ? () => true : grantKind === "fable" ? (w: LimitWindow) => /fable/i.test(w.model ?? w.label) : () => false;
  if (!windows.some(clears)) return windows;
  return windows.map((w) => {
    if (!clears(w)) return w;
    const { resetsAt: _r, resetsAtMs: _m, ...rest } = w;
    return { ...rest, usedPercent: 0 };
  });
}

/** Same semantics as overageFromUsageText, read from the body's `extra_usage` block. */
export function overageFromUsageBody(body: unknown): OverageInfo | undefined {
  const extra = (body as { extra_usage?: Record<string, unknown> | null } | null)?.extra_usage;
  if (typeof extra !== "object" || extra === null) return undefined;
  if (extra.is_enabled !== true) {
    // shortcut: seat-lacks-extra-usage matched by a loose substring on disabled_reason; tighten once real values are seen.
    const reason = str(extra.disabled_reason);
    return reason && /seat|plan|not.?(available|eligible|supported)/i.test(reason)
      ? { active: false, label: "extra usage not available on this seat", spentUsd: 0 }
      : { active: false, label: "subscription only", spentUsd: 0 };
  }
  return extra.spend_limit_reached === true
    ? { active: false, label: "out of extra usage" }
    : { active: true, label: "using extra usage" };
}

/**
 * `/usage`'s own intro sentence (currently discarded — parseUsageWindows only
 * keeps the "Current X: Y% used..." lines below it) already states whether
 * this identity is drawing on real, billed "extra usage" instead of its flat
 * subscription. The four variants below were confirmed by extracting the
 * plain-text UI strings straight out of the installed `claude` binary
 * (`strings` on the compiled executable — the same technique this project
 * already uses elsewhere for undocumented env vars): "You're now using extra
 * usage" / "Now using extra usage", "You're out of extra usage", "Your seat
 * type doesn't include extra usage", alongside the default line confirmed
 * live below. The active-overage wording was NOT observed live — doing so
 * would require actually spending real money on a real account to trigger
 * it — so only the default (confirmed live) and the three known alternates
 * (confirmed from the binary's own strings) are matched; anything else
 * yields undefined rather than guessing at a status. No dollar figure is
 * exposed anywhere in this text or the underlying `GET /api/oauth/usage`
 * fields visible in the same binary.
 *
 * Two of the four variants are confirmed-zero states — "subscription only"
 * (extra usage isn't even engaged) and "not available on this seat" (extra
 * usage isn't a thing this account could ever spend on) both unambiguously
 * mean $0, so they carry `spentUsd: 0` rather than just a label — this is
 * what lets usage/report.ts render them as an actual "$0.00" instead of
 * lumping them in with a genuinely unknown amount. "Using extra usage" and
 * "out of extra usage" are real-or-recent nonzero spend with no known
 * figure, so those stay label-only. A row with NO overage at all (undefined)
 * means the live probe didn't produce usable data — not the same as a
 * confirmed $0 — see fetchClaudeLimits: this function is only reached once
 * parseUsageWindows already found real windows in the same output.
 */
export function overageFromUsageText(stdout: string): OverageInfo | undefined {
  const first = stdout
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!first) return undefined;

  if (/now using extra usage/i.test(first)) return { active: true, label: "using extra usage" };
  if (/out of extra usage/i.test(first)) return { active: false, label: "out of extra usage" };
  if (/doesn'?t include extra usage/i.test(first)) {
    return { active: false, label: "extra usage not available on this seat", spentUsd: 0 };
  }
  if (/using your subscription/i.test(first)) return { active: false, label: "subscription only", spentUsd: 0 };
  return undefined;
}

/** The non-interactive `/usage` handler (confirmed live: `claude -p "/usage"`
 * hits the same live `fetchUtilization()` -> `GET /api/oauth/usage` call the
 * interactive dialog uses, printing plain text) is the only mechanism here —
 * no cache, no statusLine wrapper needed. `claude auth status` is checked
 * first, separately, since it's the only reliable signal for "not
 * authenticated" — the /usage output shape for that case was never actually
 * observed live (every identity on this machine turned out to be logged in
 * once the env-stripping bug was fixed), so we don't try to infer it from
 * text parsing. */
export interface ClaudeLimitsDeps extends ClaudeGatewayUsageDeps {
  /** Test hooks. */
  fetchBody?: typeof fetchUsageBodyWithResets;
  cacheDir?: string;
  reconcile?: typeof reconcileOnceForFetch;
  /** Runs the real binary; replaces the process spawn. */
  run?: (binaryPath: string, args: string[], identity: Identity, timeoutMs: number) => Promise<{ stdout: string; exitCode: number; timedOut: boolean }>;
  resolveBinary?: () => string;
  fetchResets?: typeof fetchMemberResets;
  /** Plan label read; defaults to the shared plan reader (hourly profile cache). */
  fetchPlanLabel?: typeof claudePlanLabelFor;
  /** Probe guard; defaults to the AIS_LIMITS_PROBE environment variable. */
  isProbe?: boolean;
  now?: () => number;
  lock?: ProbeLockDeps;
  backoffMs?: number;
}

function probeLockPath(identity: Identity, cacheDir: string): string {
  return join(cacheDir, "claude-limits", `${encodeURIComponent(identity.name)}.probe.lock`);
}

function probeFailurePath(identity: Identity, cacheDir: string): string {
  return join(cacheDir, "claude-limits", `${encodeURIComponent(identity.name)}.probe-failed.json`);
}

async function loadProbeFailure(identity: Identity, cacheDir: string): Promise<{ atMs: number; error: string } | undefined> {
  try {
    const parsed = JSON.parse(await readFile(probeFailurePath(identity, cacheDir), "utf8")) as { atMs?: unknown; error?: unknown };
    return typeof parsed.atMs === "number" ? { atMs: parsed.atMs, error: typeof parsed.error === "string" ? parsed.error : "usage probe failed" } : undefined;
  } catch {
    return undefined;
  }
}

async function recordProbeFailure(identity: Identity, cacheDir: string, atMs: number, error: string): Promise<void> {
  try {
    await mkdir(join(cacheDir, "claude-limits"), { recursive: true });
    await writeFile(probeFailurePath(identity, cacheDir), JSON.stringify({ atMs, error }));
  } catch {
    // Bookkeeping only.
  }
}

function lastGoodPath(identity: Identity, cacheDir: string): string {
  return join(cacheDir, "claude-limits", `${encodeURIComponent(identity.name)}.json`);
}

/** Last successful API read, kept so a 429 can still show (stale) numbers. */
export async function saveLastGood(identity: Identity, result: FetchedLimitResult, cacheDir: string): Promise<void> {
  try {
    const { identity: _identity, ...rest } = result;
    const path = lastGoodPath(identity, cacheDir);
    await mkdir(join(cacheDir, "claude-limits"), { recursive: true });
    await writeFile(path, JSON.stringify(rest));
  } catch {
    // Bookkeeping only; never fail a fetch over it.
  }
}

export async function loadLastGood(identity: Identity, cacheDir: string): Promise<FetchedLimitResult | undefined> {
  try {
    const parsed = JSON.parse(await readFile(lastGoodPath(identity, cacheDir), "utf8")) as Omit<FetchedLimitResult, "identity">;
    return Array.isArray(parsed.windows) && parsed.windows.length > 0 ? { ...parsed, identity } : undefined;
  } catch {
    return undefined;
  }
}

/** True when the read's grant list is as fresh as the shared-read TTL, or there is none to refresh (none seen, or carried stale). */
function grantsCurrent(read: FetchedLimitResult, nowMs: number): boolean {
  const reset = read.manualReset;
  if (!reset?.grants || reset.stale) return true;
  const age = nowMs - Date.parse(reset.grantsCapturedAt ?? "");
  return age >= 0 && age < FRESH_READ_TTL_MS;
}

export async function fetchClaudeLimits(identity: Identity, deps: ClaudeLimitsDeps = {}): Promise<FetchedLimitResult> {
  const cacheDir = deps.cacheDir ?? aisCacheDir();
  const base: Pick<FetchedLimitResult, "toolName" | "identity"> = { toolName: "claude", identity };

  // A login the gateway holds is read from the gateway admin API only. The gateway polls Anthropic for it; a second poll from
  // this host draws a 429 and stale figures. No reconcile, no binary and no direct call: a failed gateway read is "unavailable".
  if (claudeReadsViaGateway(identity, deps.memberRoot)) return fetchClaudeLimitsViaGateway(identity, deps);

  // ONE reconcile per fetch, before the binary runs: pi may hold a fresher
  // copy of this account's grant (claude's own copy goes stale whenever pi
  // refreshed the shared account mid-session, and pi's projected copy goes
  // stale whenever claude refreshed on its own). Cheap when the copies
  // agree; never fatal (see oauth-reconcile.ts). kimi is the precedent for
  // this pattern — its fetcher reads the freshest copy and writes a
  // refresh through to both stores; the reconcile is the same law for the
  // stores AIS can only rewrite wholesale.
  await (deps.reconcile ?? reconcileOnceForFetch)("claude", identity);

  // Shared across processes: a read younger than the TTL (by any caller) answers without touching the endpoint, unless
  // its reset grants are older. The pool poll rewrites the windows every minute but carries the grants it cannot read
  // (its endpoint has no cedar_ember), so a reset spent outside AIS would never show while pollers keep the file fresh.
  const nowMs = Date.now();
  const fresh = await freshLastGood(identity, cacheDir, nowMs);
  if (fresh && grantsCurrent(fresh, nowMs)) return fresh;

  // Fast path: one HTTP call. Any failure falls through to the spawn path below.
  const { body, status } = await (deps.fetchBody ?? fetchUsageBodyWithResets)(identity);
  const bodyValid = body !== undefined && validateClaudeUsageBody(body).ok;
  const apiWindows = bodyValid ? windowsFromUsageBody(body) : [];
  if (apiWindows.length > 0) {
    const overage = overageFromUsageBody(body);
    const extraUsage = extraUsageFromBody(body);
    // Anthropic includes cedar_ember only near a limit: without it, keep the last seen grant list (marked stale).
    const manualReset =
      manualResetFromCedarEmber((body as { cedar_ember?: unknown }).cedar_ember) ??
      carriedManualReset((await loadLastGood(identity, cacheDir))?.manualReset);
    // The shared plan reader answers from its hourly cache; no extra endpoint is polled here.
    const plan = await (deps.fetchPlanLabel ?? claudePlanLabelFor)(identity, deps, cacheDir);
    const live: FetchedLimitResult = {
      ...base,
      windows: apiWindows,
      status: "live",
      capturedAt: new Date().toISOString(),
      ...(overage ? { overage } : {}),
      ...(extraUsage ? { extraUsage } : {}),
      ...(manualReset ? { manualReset } : {}),
      ...(plan ? { plan } : {}),
    };
    await saveLastGood(identity, live, cacheDir);
    return live;
  }
  // 429: the `claude -p /usage` spawn hits the same endpoint, so spawning
  // only adds seconds. Serve the last good read (stale marker comes from its
  // capturedAt) or fail fast.
  if (status === 429) {
    const last = await loadLastGood(identity, cacheDir);
    if (last) return { ...last, status: "cached" };
    return { ...base, windows: [], status: "unavailable", error: "rate-limited by Anthropic usage endpoint, retry shortly" };
  }

  const cachedOr = async (error: string): Promise<FetchedLimitResult> => {
    const last = await loadLastGood(identity, cacheDir);
    return last ? { ...last, status: "cached" } : { ...base, windows: [], status: "unavailable", error };
  };

  // A usage probe must never start another probe (see shared/limits-probe.ts).
  if (deps.isProbe ?? isLimitsProbe()) return cachedOr("usage probes are disabled inside a usage probe");

  // Back off after a failed spawn, so a broken or empty probe is not repeated by every caller.
  const nowFn = deps.now ?? Date.now;
  const backoffMs = deps.backoffMs ?? PROBE_BACKOFF_MS;
  const failure = await loadProbeFailure(identity, cacheDir);
  if (failure && nowFn() - failure.atMs >= 0 && nowFn() - failure.atMs < backoffMs) {
    return cachedOr(`${failure.error} (not retried within ${Math.round(backoffMs / 60_000)} min)`);
  }

  let binaryPath: string;
  try {
    binaryPath = (deps.resolveBinary ?? (() => resolveRealBinary("claude")))();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...base, windows: [], status: "unavailable", error: message };
  }

  // One probe per identity at a time, across processes.
  const release = await acquireProbeLock(probeLockPath(identity, cacheDir), LOCK_STALE_AFTER_MS, { now: nowFn, ...deps.lock });
  if (!release) return cachedOr("another usage probe for this identity is running");
  try {
    const result = await probeViaSpawn(identity, base, cacheDir, binaryPath, deps);
    if (result.status === "live") {
      await saveLastGood(identity, result, cacheDir);
      await unlink(probeFailurePath(identity, cacheDir)).catch(() => undefined);
      return result;
    }
    if (result.error) await recordProbeFailure(identity, cacheDir, nowFn(), result.error);
    return result;
  } finally {
    await release();
  }
}

async function probeViaSpawn(
  identity: Identity,
  base: Pick<FetchedLimitResult, "toolName" | "identity">,
  cacheDir: string,
  binaryPath: string,
  deps: ClaudeLimitsDeps,
): Promise<FetchedLimitResult> {
  const run = deps.run ?? runReal;
  let authStdout: string;
  let authTimedOut: boolean;
  try {
    ({ stdout: authStdout, timedOut: authTimedOut } = await run(
      binaryPath,
      ["auth", "status"],
      identity,
      AUTH_STATUS_TIMEOUT_MS,
    ));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...base, windows: [], status: "unavailable", error: `could not check auth status: ${message}` };
  }
  if (authTimedOut) {
    return {
      ...base,
      windows: [],
      status: "unavailable",
      error: `claude auth status did not respond within ${AUTH_STATUS_TIMEOUT_MS / 1000}s (hung — not a billing issue)`,
    };
  }

  let loggedIn = false;
  try {
    loggedIn = JSON.parse(authStdout).loggedIn === true;
  } catch {
    return { ...base, windows: [], status: "unavailable", error: "could not parse auth status" };
  }
  if (!loggedIn) {
    return { ...base, windows: [], status: "unavailable", error: "not authenticated" };
  }

  let usageStdout: string;
  let usageTimedOut: boolean;
  try {
    ({ stdout: usageStdout, timedOut: usageTimedOut } = await run(
      binaryPath,
      USAGE_PROBE_ARGS,
      identity,
      USAGE_TIMEOUT_MS,
    ));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...base, windows: [], status: "unavailable", error: `usage fetch failed: ${message}` };
  }
  // Confirmed live (2026-07-17) against two real, fully-authenticated
  // Claude.ai identities (team + max plans, 0% usage on both, not an
  // API-key/console-billing account): `claude -p "/usage"` can hang
  // indefinitely with zero output — not a fast auth/billing rejection — for
  // reasons outside this tool (isolated to the real binary itself, no MCP
  // servers, no plugins, reproducible with --strict-mcp-config). That case
  // must not be reported as "no subscription rate-limit data", which reads
  // as a billing-type explanation; it's a hang, plain and simple.
  if (usageTimedOut) {
    return {
      ...base,
      windows: [],
      status: "unavailable",
      error: `claude -p "/usage" did not respond within ${USAGE_TIMEOUT_MS / 1000}s (hung — not a billing issue; try re-authenticating or check for an Anthropic-side incident)`,
    };
  }

  const windows = parseUsageWindows(usageStdout);
  if (windows.length === 0) {
    return {
      ...base,
      windows: [],
      status: "unavailable",
      error: "no subscription rate-limit data (may be using API-key/console billing instead of a Claude.ai plan)",
    };
  }

  const overage = overageFromUsageText(usageStdout);
  // Non-fatal and sequential: it may refresh the token, which must not race the /usage spawn above.
  const manualReset = (await (deps.fetchResets ?? fetchMemberResets)(identity)) ?? carriedManualReset((await loadLastGood(identity, cacheDir))?.manualReset);
  const plan = await (deps.fetchPlanLabel ?? claudePlanLabelFor)(identity, deps, cacheDir);
  return {
    ...base,
    windows,
    status: "live",
    capturedAt: new Date().toISOString(),
    ...(overage ? { overage } : {}),
    ...(manualReset ? { manualReset } : {}),
    ...(plan ? { plan } : {}),
  };
}
