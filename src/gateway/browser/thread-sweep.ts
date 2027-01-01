import { SWEEP_END_TOOL, SWEEP_LIST_TOOL, type CallRequest, type CallResult } from "../../browser/protocol.ts";
import type { BrowserBinding } from "../../browser/types.ts";
import type { GatewayMetrics } from "../metrics.ts";
import { stableChatId } from "../../browser/chat-id.ts";

/**
 * Closes the Chrome tab groups of finished T3 threads. The agent closes its own group when its session ends. This sweep is
 * the second line for a session that ended without a notice (SIGKILL, a lost pod, an HTTP client that sent no DELETE).
 *
 * Rules (same as the Chelator sweep of Firefox leases):
 * - One T3 node does not answer: skip the whole run and close nothing.
 * - A root thread that is not in the list of open threads (settled, archived or deleted): close its groups. A list at its cap may hide an open thread, so keep.
 * - A root thread that is idle or failed for longer than the idle limit: close.
 * - A thread that runs or waits: keep.
 * - Only the normal session end runs in the browser: tabs the session created close, a tab that waits for the user stays, a saved group stays.
 * This replaces the "time alone never closes" rule of 12 Dec 2026 for threads that T3 reports as finished or idle for 30 min.
 */

/** The T3 list holds at most this many threads. */
export const T3_LIST_CAP = 200;

export interface T3Thread { id: string; state?: string; since?: string }
export interface T3View { open: Map<string, T3Thread>; capped: boolean }
export type Verdict = { keep: true; why: string } | { keep: false; why: string };

export interface SweepConfig { t3Urls: string[]; idleMs: number; intervalMs: number; dryRun: boolean }

export function sweepConfigFromEnv(env: Record<string, string | undefined>): SweepConfig | undefined {
  const urls = (env.BROWSER_SWEEP_T3_URLS ?? "").split(",").map((u) => u.trim()).filter(Boolean);
  if (urls.length === 0) return undefined;
  const num = (v: string | undefined, d: number): number => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) && n > 0 ? n : d; };
  return { t3Urls: urls, idleMs: num(env.BROWSER_SWEEP_IDLE_SECONDS, 1800) * 1000, intervalMs: num(env.BROWSER_SWEEP_INTERVAL_SECONDS, 600) * 1000, dryRun: env.BROWSER_SWEEP_DRY_RUN === "true" };
}

export function decide(root: string, t3: T3View, now: number, idleMs: number): Verdict {
  const t = t3.open.get(root);
  if (!t) return t3.capped ? { keep: true, why: "thread list is at its cap" } : { keep: false, why: "thread is settled, archived or deleted" };
  if (t.state !== "idle" && t.state !== "failed") return { keep: true, why: "thread has an active run" };
  const since = t.since ? Date.parse(t.since) : NaN;
  if (!Number.isFinite(since)) return { keep: true, why: "thread has no change time" };
  return now - since > idleMs ? { keep: false, why: "thread is idle past the limit" } : { keep: true, why: "thread is idle for a short time" };
}

export async function fetchT3(urls: string[], fetchFn: typeof fetch = fetch): Promise<T3View> {
  const view: T3View = { open: new Map(), capped: false };
  for (const url of urls) {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`${url}: status ${res.status}`);
    const body = (await res.json()) as { threads?: T3Thread[] };
    const list = Array.isArray(body.threads) ? body.threads : [];
    if (list.length >= T3_LIST_CAP) view.capped = true;
    // A tab group holds the chat id the shim sent: the thread id itself, or a `t3h:` digest for a long id that holds `%`. Key the list the same way.
    for (const t of list) if (typeof t.id === "string") view.open.set(stableChatId({ T3CODE_THREAD_ID: t.id }) ?? t.id, t);
  }
  return view;
}

export interface SweepHub {
  connected(): BrowserBinding[];
  extensionVersion?(binding: string): string | undefined;
  call(browser: string, req: CallRequest, timeoutMs: number): Promise<CallResult>;
}

export interface SweepOutcome { result: "ok" | "skipped"; roots: number; ended: number }

const SWEEP_SESSION = { id: "thread-sweep", identity: "thread-sweep", label: "thread sweep" } as const;

const textOf = (r: CallResult): string | undefined => (r.ok ? r.content.find((c) => c.type === "text")?.text : undefined);

/** One sweep over every connected browser. A T3 node that does not answer gives `skipped` and closes nothing. */
export async function runThreadSweep(hub: SweepHub, cfg: SweepConfig, opts: { now?: () => number; fetchFn?: typeof fetch; log?: (m: string) => void; metrics?: Pick<GatewayMetrics, "browserCall"> } = {}): Promise<SweepOutcome> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const now = opts.now ?? Date.now;
  const out: SweepOutcome = { result: "ok", roots: 0, ended: 0 };
  const lists: Array<{ browser: string; roots: string[] }> = [];
  log(`thread-sweep: connected browsers: ${hub.connected().map((b) => `${b.name}@${hub.extensionVersion?.(b.name) ?? "unknown"}`).join(", ") || "none"}`);
  for (const b of hub.connected()) {
    let why = "no answer";
    const r = await hub.call(b.name, { id: crypto.randomUUID(), session: SWEEP_SESSION, tool: SWEEP_LIST_TOOL, args: {} }, 10_000).catch((e: unknown) => { why = e instanceof Error ? e.message : String(e); return undefined; });
    if (r && !r.ok) why = `${r.error}: ${r.message}`;
    const text = r ? textOf(r) : undefined;
    if (!text) { log(`thread-sweep: browser=${b.name} gave no list version=${hub.extensionVersion?.(b.name) ?? "unknown"} (${why.slice(0, 200)})`); continue; }
    try {
      const parsed = JSON.parse(text) as { roots?: Array<{ root?: unknown }> };
      lists.push({ browser: b.name, roots: (parsed.roots ?? []).map((x) => x.root).filter((x): x is string => typeof x === "string") });
    } catch { log(`thread-sweep: browser=${b.name} gave an unreadable list`); }
  }
  const all = new Set(lists.flatMap((l) => l.roots));
  out.roots = all.size;
  if (all.size === 0) { log("thread-sweep: no browser holds a thread group, nothing to check"); return out; }
  let t3: T3View;
  try {
    t3 = await fetchT3(cfg.t3Urls, opts.fetchFn);
  } catch (e) {
    log(`thread-sweep: T3 is not reachable (${e instanceof Error ? e.message : String(e)}); nothing closed`);
    opts.metrics?.browserCall(SWEEP_END_TOOL, "timeout", 0);
    return { ...out, result: "skipped" };
  }
  for (const { browser, roots } of lists) {
    for (const root of [...new Set(roots)].sort()) {
      const v = decide(root, t3, now(), cfg.idleMs);
      if (v.keep) { log(`thread-sweep: keep thread=${root} browser=${browser} (${v.why})`); continue; }
      if (cfg.dryRun) { log(`thread-sweep: would close thread=${root} browser=${browser} (${v.why})`); continue; }
      const r = await hub.call(browser, { id: crypto.randomUUID(), session: SWEEP_SESSION, tool: SWEEP_END_TOOL, args: { root } }, 30_000).catch(() => undefined);
      if (r?.ok) { out.ended += 1; log(`thread-sweep: closed thread=${root} browser=${browser} (${v.why}) ${textOf(r) ?? ""}`); opts.metrics?.browserCall(SWEEP_END_TOOL, "ok", 0); }
      else { log(`thread-sweep: close failed thread=${root} browser=${browser}`); opts.metrics?.browserCall(SWEEP_END_TOOL, "internal", 0); }
    }
  }
  return out;
}

/** Starts the periodic sweep (every `cfg.intervalMs`, plus an initial tick shortly after start). Returns a stop function. A run never overlaps itself and never throws. */
export function startThreadSweep(hub: SweepHub, cfg: SweepConfig, opts: Parameters<typeof runThreadSweep>[2] = {}): () => void {
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try { await runThreadSweep(hub, cfg, opts); } catch (e) { (opts.log ?? console.log)(`thread-sweep: run failed: ${e instanceof Error ? e.message : String(e)}`); } finally { running = false; }
  };
  const timer = setInterval(() => void tick(), cfg.intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
