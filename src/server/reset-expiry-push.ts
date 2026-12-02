import { trySharedFileLock } from "../shared/file-lock.ts";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { POOL_RESET_THRESHOLD, poolLimitsPath, type PoolResetReview, type PoolThreshold } from "../gateway/pool-reset-view.ts";
import type { ToolLimitResult } from "../cli/limits/types.ts";
import { pushStateStore, readPushDoc, updatePushDoc, type PushStateStore } from "./push-state.ts";
import { consoleWebDir } from "./state.ts";
import { loadSubscriptions, persistentPushDir, sendToAll, type PushMessage, type SendResult } from "./web-push.ts";
import type { ScanResult } from "./scan-worker.ts";

/**
 * Push reminders for unspent manual resets before they expire: once when a
 * reset is 7 days from its end, again at 3 days, and a last time at 24 hours.
 * Sources are the same limits the console shows: Claude reset grants
 * (`manualReset.grants[].endsAt`, including the last list Anthropic sent) and
 * Codex reset credits (`manualReset.creditExpiries`). Swap pool rows mirror a
 * member's login and are skipped, so a member's grant is not announced twice.
 *
 * The check runs hourly in the daemon and only scans limits when at least one
 * browser has subscribed. Sent stages are kept in `reset-expiry-push.json`, so a
 * daemon restart never repeats a reminder. A reset first seen inside a later
 * stage (say 2 days left) gets that one reminder, not the earlier ones.
 */

export type ExpiryStage = "7d" | "3d" | "24h";

const DAY_MS = 24 * 3600 * 1000;
/** Most urgent first. */
const STAGES: { stage: ExpiryStage; withinMs: number }[] = [
  { stage: "24h", withinMs: DAY_MS },
  { stage: "3d", withinMs: 3 * DAY_MS },
  { stage: "7d", withinMs: 7 * DAY_MS },
];
const RANK: Record<ExpiryStage, number> = { "7d": 1, "3d": 2, "24h": 3 };

export const DEFAULT_RESET_PUSH_INTERVAL_MS = 3600 * 1000;
export const POOL_PUSH_INTERVAL_MS = 5 * 60_000;
const FIRST_TICK_DELAY_MS = 60_000;

export interface ExpiringReset {
  /** Stable per account and grant: provider, identity, grant id and end time. */
  key: string;
  provider: string;
  identity: string;
  label: string;
  /** Resets left on the grant, when the provider says (Claude). */
  resetsLeft?: number;
  endsAt: string;
}

const PROVIDER_NAME: Record<string, string> = { anthropic: "Claude", openai: "Codex" };

function providerLabel(provider: string, toolName: string): string {
  return PROVIDER_NAME[provider] ?? (toolName === "claude" ? "Claude" : toolName === "codex" ? "Codex" : provider);
}

function providerName(result: Pick<ToolLimitResult, "provider" | "toolName">): string {
  return providerLabel(result.provider, result.toolName);
}

/** Every unspent reset with a known end in the future, from one limits payload. */
export function expiringResets(results: ToolLimitResult[], now: number): ExpiringReset[] {
  const out = new Map<string, ExpiringReset>();
  for (const r of results) {
    if (r.identity?.swapPool !== undefined || r.identity?.retired) continue;
    const reset = r.manualReset;
    if (!reset) continue;
    const identity = r.identity.name;
    const add = (id: string, label: string | undefined, endsAt: string | undefined, resetsLeft?: number) => {
      if (!endsAt) return;
      const ms = Date.parse(endsAt);
      if (!Number.isFinite(ms) || ms <= now) return;
      const key = `${r.provider}|${identity}|${id}|${endsAt}`;
      out.set(key, { key, provider: providerName(r), identity, label: label ?? id, ...(resetsLeft !== undefined ? { resetsLeft } : {}), endsAt });
    };
    for (const g of reset.grants ?? []) if (g.resetsLeft > 0) add(g.id, g.label, g.endsAt, g.resetsLeft);
    for (const c of reset.creditExpiries ?? []) add(c.id, c.label, c.endsAt);
  }
  return [...out.values()];
}

export function stageFor(endsAt: string, now: number): ExpiryStage | undefined {
  const left = Date.parse(endsAt) - now;
  if (!(left > 0)) return undefined;
  // STAGES is most urgent first: the first window that holds the time left wins.
  return STAGES.find((s) => left <= s.withinMs)?.stage;
}

function timeLeft(endsAt: string, now: number): string {
  const hours = Math.max(1, Math.round((Date.parse(endsAt) - now) / 3600_000));
  if (hours < 36) return `${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

export function messageFor(item: ExpiringReset, now: number, timeZone?: string): PushMessage {
  const when = new Date(item.endsAt).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    ...(timeZone ? { timeZone } : {}),
  });
  const left = item.resetsLeft !== undefined && item.resetsLeft > 1 ? ` (${item.resetsLeft} left)` : "";
  return {
    title: `${item.provider} reset expires in ${timeLeft(item.endsAt, now)}`,
    body: `${item.identity}: ${item.label}${left}. Use it before ${when}.`,
    tag: `reset-expiry:${item.key}`,
    url: "/limits",
  };
}

interface SentState {
  /** key -> most urgent stage already sent. */
  sent: Record<string, ExpiryStage>;
}

const RESET_DOC = "reset-expiry-push.json";
const POOL_DOC = "pool-threshold-push.json";

function parseState(text: string | undefined): SentState {
  try {
    const parsed = JSON.parse(text ?? "") as Partial<SentState>;
    return { sent: parsed.sent && typeof parsed.sent === "object" ? parsed.sent : {} };
  } catch {
    return { sent: {} };
  }
}

/** Merges with what another replica wrote in between: the most urgent stage per reset wins; ended resets go. */
async function saveGatewayState(store: PushStateStore, state: SentState, now: number): Promise<void> {
  await updatePushDoc(store, RESET_DOC, (text) => {
    const merged: Record<string, ExpiryStage> = { ...parseState(text).sent };
    for (const [key, stage] of Object.entries(state.sent)) if (!merged[key] || RANK[merged[key]!] < RANK[stage]) merged[key] = stage;
    for (const key of Object.keys(merged)) if (!(Date.parse(key.slice(key.lastIndexOf("|") + 1)) > now)) delete merged[key];
    return { next: `${JSON.stringify({ sent: merged }, null, 2)}\n`, result: undefined };
  });
}

export function resetPushStatePath(dir: string = persistentPushDir() ?? consoleWebDir()): string {
  return join(dir, "reset-expiry-push.json");
}

async function loadState(path: string): Promise<SentState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<SentState>;
    return { sent: parsed.sent && typeof parsed.sent === "object" ? parsed.sent : {} };
  } catch {
    return { sent: {} };
  }
}

async function saveState(path: string, state: object): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.partial`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

interface PoolEpisode {
  startedAt: number;
  /** Set only once an alert was started. Older files have none: they also held pools that never had a reset. */
  alerted: 1;
  recovered?: true;
}

/** How long a "no reset available" review answer holds before the gateway is asked again. */
export const POOL_REVIEW_RECHECK_MS = 30 * 60_000;

function poolMessage(row: PoolThreshold, url: string, kind: "crossing" | "below" | "verified"): PushMessage {
  const percent = row.percent;
  const usage = percent !== undefined && Number.isFinite(percent)
    ? `${percent >= POOL_RESET_THRESHOLD ? Math.round(percent) : Math.floor(percent)}% used`
    : undefined;
  const detail = kind === "verified" ? ["Reset verified", usage].filter(Boolean).join(" · ") : usage;
  const crossing = kind === "crossing";
  return {
    title: crossing ? `Pool usage at ${POOL_RESET_THRESHOLD}% or higher` : "Pool usage update",
    body: `${providerLabel(row.tool, row.tool)} · ${row.pool} · ${detail}`,
    tag: `pool-threshold:${url}`,
    url: crossing ? `${url}?reset=1` : url,
    ...(crossing ? { poolAlert: "review" as const } : {}),
  };
}

function parsePoolEpisodes(text: string | undefined): Record<string, PoolEpisode> {
  if (text === undefined) return {};
  try {
    const episodes = JSON.parse(text) as Record<string, Partial<PoolEpisode>>;
    if (!episodes || typeof episodes !== "object" || Array.isArray(episodes)) return {};
    return Object.fromEntries(Object.entries(episodes).filter(([, episode]) => episode?.alerted === 1)) as Record<string, PoolEpisode>;
  } catch {
    return {};
  }
}

async function loadPoolEpisodes(path: string): Promise<Record<string, PoolEpisode>> {
  try {
    const episodes = JSON.parse(await readFile(path, "utf8")) as Record<string, Partial<PoolEpisode>>;
    if (!episodes || typeof episodes !== "object" || Array.isArray(episodes)) throw new Error("Invalid pool push state.");
    // An episode without the marker came from code that saved every crossing, even a pool with no
    // reset. Its follow-up would be the very alert the owner does not want, so drop it, send nothing.
    return Object.fromEntries(Object.entries(episodes).filter(([, episode]) => episode?.alerted === 1)) as Record<string, PoolEpisode>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export interface ResetExpiryNotifierDeps {
  intervalMs?: number;
  /** The daemon's limits scan (shared cache with /api/limits). */
  scanLimits: () => Promise<ScanResult<{ results?: ToolLimitResult[] }>>;
  scanPoolThresholds?: () => Promise<PoolThreshold[]>;
  reviewPoolReset?: (tool: string, pool: string) => Promise<PoolResetReview | undefined>;
  poolStatePath?: string;
  send?: (message: PushMessage) => Promise<SendResult>;
  hasSubscribers?: () => Promise<boolean>;
  statePath?: string;
  now?: () => number;
  log?: (message: string) => void;
  /** IANA zone for the time in the message; defaults to AIS_PUSH_TIMEZONE, then TZ. */
  timeZone?: string;
}

export interface ResetExpiryStatus {
  running: boolean;
  lastCheckAt: string | null;
  lastError: string | null;
  lastSent: number;
}

export class ResetExpiryNotifier {
  private timer: ReturnType<typeof setInterval> | undefined;
  private bootTimer: ReturnType<typeof setTimeout> | undefined;
  private poolTimer: ReturnType<typeof setInterval> | undefined;
  private poolBootTimer: ReturnType<typeof setTimeout> | undefined;
  private ticking = false;
  private checkingPools = false;
  /** Pool path -> time before which a "not available" review answer stands. Never holds `available`. */
  private readonly noResetUntil = new Map<string, number>();
  private lastCheckAt: string | null = null;
  private lastError: string | null = null;
  private lastSent = 0;

  constructor(private readonly deps: ResetExpiryNotifierDeps) {}

  start(): void {
    if (this.timer) return;
    const interval = this.deps.intervalMs ?? DEFAULT_RESET_PUSH_INTERVAL_MS;
    this.bootTimer = setTimeout(() => void this.tick(), Math.min(FIRST_TICK_DELAY_MS, interval));
    this.bootTimer.unref?.();
    this.timer = setInterval(() => void this.tick(), interval);
    this.timer.unref?.();
    if (this.deps.scanPoolThresholds) {
      this.poolBootTimer = setTimeout(() => void this.tickPools(), FIRST_TICK_DELAY_MS);
      this.poolBootTimer.unref?.();
      this.poolTimer = setInterval(() => void this.tickPools(), POOL_PUSH_INTERVAL_MS);
      this.poolTimer.unref?.();
    }
  }

  stop(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer);
    if (this.timer) clearInterval(this.timer);
    if (this.poolBootTimer) clearTimeout(this.poolBootTimer);
    if (this.poolTimer) clearInterval(this.poolTimer);
    this.poolBootTimer = undefined;
    this.poolTimer = undefined;
    this.timer = undefined;
    this.bootTimer = undefined;
  }

  status(): ResetExpiryStatus {
    return { running: this.timer !== undefined, lastCheckAt: this.lastCheckAt, lastError: this.lastError, lastSent: this.lastSent };
  }

  /** One check: scan limits, send each reset's newly reached stage, record it. Never throws. */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let releaseLock: (() => Promise<void>) | undefined;
    try {
      const hasSubscribers = this.deps.hasSubscribers ?? (async () => (await loadSubscriptions()).length > 0);
      if (!(await hasSubscribers())) return 0;
      // Gateway mode keeps the state in PostgreSQL and writes no file; an explicit statePath means file mode.
      const store = this.deps.statePath === undefined ? await pushStateStore() : undefined;
      const sharedDir = this.deps.statePath === undefined && !store ? persistentPushDir() : undefined;
      const path = this.deps.statePath ?? resetPushStatePath(sharedDir);
      // Both pods see the same subscribers during a rollout. Only one sends each stage.
      if (sharedDir) {
        releaseLock = await trySharedFileLock(path);
        if (!releaseLock) return 0;
      }
      const scan = await this.deps.scanLimits();
      if (!scan.ok) throw new Error(scan.error ?? "limits scan failed");
      const now = (this.deps.now ?? Date.now)();
      const state = store ? parseState(await readPushDoc(store, RESET_DOC)) : await loadState(path);
      const items = expiringResets(scan.payload?.results ?? [], now);
      const send = this.deps.send ?? ((m: PushMessage) => sendToAll(m, { log: this.log }));
      const timeZone = this.deps.timeZone ?? (process.env.AIS_PUSH_TIMEZONE?.trim() || undefined);
      let sent = 0;
      for (const item of items) {
        const stage = stageFor(item.endsAt, now);
        if (!stage) continue;
        const prev = state.sent[item.key];
        if (prev && RANK[prev] >= RANK[stage]) continue;
        const result = await send(messageFor(item, now, timeZone));
        // Recorded only once a browser took it, so a push service outage retries next hour.
        if (result.sent > 0) {
          state.sent[item.key] = stage;
          sent++;
        }
      }
      // Forget resets that have ended.
      for (const key of Object.keys(state.sent)) {
        const endsAt = key.slice(key.lastIndexOf("|") + 1);
        if (!(Date.parse(endsAt) > now)) delete state.sent[key];
      }
      if (store) await saveGatewayState(store, state, now);
      else await saveState(path, state);
      this.lastSent = sent;
      this.lastError = null;
      if (sent > 0) this.log(`reset-expiry push: sent ${sent} reminder${sent === 1 ? "" : "s"}`);
      return sent;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.log(`reset-expiry push: ${this.lastError}`);
      return 0;
    } finally {
      try {
        await releaseLock?.();
      } finally {
        this.lastCheckAt = new Date((this.deps.now ?? Date.now)()).toISOString();
        this.ticking = false;
      }
    }
  }

  async tickPools(): Promise<number> {
    if (!this.deps.scanPoolThresholds || this.checkingPools) return 0;
    this.checkingPools = true;
    let sent = 0;
    let releaseLock: (() => Promise<void>) | undefined;
    try {
      const hasSubscribers = this.deps.hasSubscribers ?? (async () => (await loadSubscriptions()).length > 0);
      if (!await hasSubscribers()) return 0;
      const store = this.deps.poolStatePath === undefined ? await pushStateStore() : undefined;
      const path = this.deps.poolStatePath ?? join(persistentPushDir() ?? consoleWebDir(), "pool-threshold-push.json");
      if (!store) {
        releaseLock = await trySharedFileLock(path);
        if (!releaseLock) return 0;
      }
      const episodes = store ? parsePoolEpisodes(await readPushDoc(store, POOL_DOC)) : await loadPoolEpisodes(path);
      const saveEpisodes = async (): Promise<void> => {
        if (!store) return saveState(path, episodes);
        await updatePushDoc(store, POOL_DOC, () => ({ next: `${JSON.stringify(episodes, null, 2)}\n`, result: undefined }));
      };
      const send = this.deps.send ?? ((message: PushMessage) => sendToAll(message, { log: this.log }));
      for (const row of await this.deps.scanPoolThresholds()) {
        const percent = row.percent;
        const observed = percent !== undefined && Number.isFinite(percent);
        const url = poolLimitsPath(row.tool, row.pool);
        const episode = episodes[url];
        const below = row.complete && observed && percent < POOL_RESET_THRESHOLD;
        if (below) this.noResetUntil.delete(url);
        if (episode) {
          const verified = (row.verifiedResetAt ?? 0) > episode.startedAt;
          if (!below && (!verified || episode.recovered)) continue;
          if (below) delete episodes[url];
          else episodes[url] = { ...episode, recovered: true };
          await saveEpisodes();
          if (!episode.recovered && (await send(poolMessage(row, url, verified ? "verified" : "below"))).sent > 0) sent++;
        } else if (observed && percent >= POOL_RESET_THRESHOLD) {
          // A crossing is worth an alert only when a reset is really available. Without one, no
          // episode starts and nothing is sent, so a reset that appears later in the same stay
          // above the threshold still gets its one alert.
          // The review makes live provider calls, so a "not available" answer stands for 30 minutes.
          const now = (this.deps.now ?? Date.now)();
          if ((this.noResetUntil.get(url) ?? 0) > now) continue;
          const review = this.deps.reviewPoolReset
            ? await this.deps.reviewPoolReset(row.tool, row.pool).catch(() => undefined)
            : undefined;
          if (review?.availability !== "available") {
            // A failed or missing review is retried on the next tick: only a real answer is held.
            if (review) this.noResetUntil.set(url, now + POOL_REVIEW_RECHECK_MS);
            continue;
          }
          this.noResetUntil.delete(url);
          episodes[url] = { startedAt: row.observedAt, alerted: 1 };
          await saveEpisodes();
          if ((await send(poolMessage(row, url, "crossing"))).sent > 0) sent++;
        }
      }
      return sent;
    } catch (error) {
      this.log(`pool threshold push: ${error instanceof Error ? error.message : String(error)}`);
      return sent;
    } finally {
      try {
        await releaseLock?.();
      } finally {
        this.checkingPools = false;
      }
    }
  }

  private log = (message: string): void => {
    (this.deps.log ?? ((m: string) => console.error(m)))(message);
  };
}
