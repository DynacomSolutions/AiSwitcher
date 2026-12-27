import { isIP } from "node:net";
import { join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { existsSync, statSync } from "node:fs";
import { browserAuthFromEnv } from "./browser-authorize.ts";
import { createApp, createWidgetService } from "./app.ts";
import { parseWidgetsLinkBase, parseWidgetsPort, widgetsListenerFetch } from "./widgets.ts";
import { AuthRefreshScheduler, parseRefreshIntervalMs } from "./auth-refresh.ts";
import { loadSpendGuardConfig, SpendGuardScheduler } from "./spend-guard.ts";
import { PoolSwapScheduler } from "../identities/pool/scheduler.ts";
import { allAdapters } from "../identities/pool/registry.ts";
import { LoginFlowManager } from "./login-flows.ts";
import { migrateGeminiRegistry } from "./gemini-registry-migrate.ts";
import { GeminiLoginManager } from "./gemini-login.ts";
import { GatewayAppsEnsurer } from "./gateway-ensure.ts";
import { clearServerState, consoleWebDir, newConsoleToken, writeServerState } from "./state.ts";
import { ensureUsableCwd } from "../shared/exec.ts";
import type { ConsoleAppDeps } from "./app.ts";
import { runScanIsolated, stopScanWorkers, stopUsageSnapshotSampler, warmUsageCaches } from "./workers.ts";
import type { ResetExpiryNotifier } from "./reset-expiry-push.ts";
import { isAisLive, isLiveImageUser } from "../shared/live-mode.ts";
import { warmLimitsThenReady } from "./limits-warm.ts";
import { startModelPriceRefresh } from "../identities/model-price-source.ts";
import { ServerLifecycle, stopServerAfterDrain, trackResponseBody } from "./lifecycle.ts";
import { consoleHaConfig, consoleHaEnabled, consoleHostReceiver } from "./console-ha.ts";
import { startConsoleHistoricalIngestFromEnv } from "./historical-ingest.ts";
import { startConcurrencySampler } from "./concurrency-sampler.ts";
import { postGatewayConcurrencySample } from "../gateway/usage-view.ts";

export interface ServeOptions {
  port?: number;
  host?: string;
  distDir?: string;
  /** Test hook: skip writing the state file / signal handlers. */
  managed?: boolean;
  /** Self-terminate after this many ms with no request. Undefined (the
   * default for every explicit `ais web start`/`--foreground` and for the
   * k8s pod's direct `ais web --serve-internal`) means "run forever, until
   * `ais web stop`" — unchanged, explicit-daemon behaviour. Only a caller
   * that spawns the daemon IMPLICITLY on someone's behalf (see
   * cli/web.ts's ensureConsoleRunning) should ever pass this: it is what
   * keeps a console daemon spawned as a side effect (e.g. `ais herdr`'s
   * overview panel) from outliving the session that incidentally needed
   * it, without the client having to track/kill a pid it may not even be
   * the sole user of (another consumer's own request resets the timer). */
  idleShutdownMs?: number;
}

export const DEFAULT_CONSOLE_PORT = 47129;

/** Pure decision behind the idle-shutdown timer, exported so it is
 * unit-testable without booting a real Bun.serve instance or touching
 * process.exit (the real shutdown path). */
export function isIdleTooLong(lastActivityMs: number, nowMs: number, idleShutdownMs: number): boolean {
  return nowMs - lastActivityMs >= idleShutdownMs;
}

/** How often the idle timer polls: frequent enough that a daemon does not
 * linger long past its budget, but never faster than 1s or more than every
 * 30s regardless of how large idleShutdownMs is. */
export function idleCheckIntervalMs(idleShutdownMs: number): number {
  return Math.min(30_000, Math.max(1_000, Math.floor(idleShutdownMs / 4)));
}

/** Validate the real SPA shell and every local executable/style asset it names. */
export function validateWarmHtml(html: string, contentType: string, distDir: string): void {
  if (!contentType.toLowerCase().includes("text/html")) {
    throw new Error(`console warm render returned unexpected content type: ${contentType || "missing"}`);
  }
  if (!/^\s*<!doctype\s+html\b/i.test(html) || !/<html\b/i.test(html)) {
    throw new Error("console warm render did not return an HTML document");
  }

  const references: string[] = [];
  for (const match of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) references.push(match[1]);
  for (const match of html.matchAll(/<link\b(?=[^>]*\brel=["'][^"']*stylesheet[^"']*["'])[^>]*\bhref=["']([^"']+)["'][^>]*>/gi)) references.push(match[1]);
  for (const reference of references) {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(reference)) continue;
    const pathname = decodeURIComponent(reference.split(/[?#]/, 1)[0]).replace(/^\/+/, "");
    const assetPath = resolve(distDir, pathname);
    if (!pathname || (relative(resolve(distDir), assetPath).startsWith("..")) || !existsSync(assetPath)) {
      throw new Error(`console warm render references a missing asset: ${reference}`);
    }
  }
}

/** Build the authenticated loopback request used to warm the app before bind. */
export function createConsoleWarmRequest(path: string, port: number, token: string): Request {
  const host = `127.0.0.1:${port}`;
  return new Request(`http://${host}${path}`, {
    headers: {
      Host: host,
      Authorization: `Bearer ${token}`,
    },
  });
}

/** AIS_WEB_ALLOWED_HOSTS: comma-separated extra vhostnames the guard trusts
 * like loopback peers (e.g. `ais.localhost` in front of a reverse proxy,
 * where every peer address is the proxy). Empty/absent keeps the default
 * loopback-only trust model. */
export function parseAllowedHosts(raw: string | undefined): ReadonlySet<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h.length > 0),
  );
}

export function assertConsoleUserAllowed(
  env: NodeJS.ProcessEnv = process.env,
  username?: () => string,
  markerExists?: (path: string) => boolean,
): void {
  if (isLiveImageUser(env, username, markerExists)) {
    throw new Error("the AIS console server is disabled for the live image user");
  }
}

/** Boots the console HTTP server in THIS process. Used directly by
 * `ais web --foreground` and by the detached daemon spawned by
 * `ais web start`; tests call createApp() instead. */
export async function startConsoleServer(options: ServeOptions = {}): Promise<{ port: number; token: string; stop: () => void }> {
  assertConsoleUserAllowed();
  // The daemon outlives whatever directory launched it. A deleted cwd makes
  // every child spawn fail with a confusing POSIX permission/ENOENT error
  // (scan workers, sync kick-offs, fix actions), so land on $HOME up front.
  const ha = consoleHaConfig();
  const hostReceiver = ha ? undefined : consoleHostReceiver();
  if (!ha) ensureUsableCwd();
  const port = options.port ?? (Number.parseInt(process.env.AIS_WEB_PORT ?? "", 10) || DEFAULT_CONSOLE_PORT);
  const host = options.host ?? process.env.AIS_WEB_HOST ?? "127.0.0.1";
  const local = ha ? undefined : await startLocalConsoleJobs();
  const browserAuth = await browserAuthFromEnv(process.env, ha?.storeSettings());
  const token = ha?.token ?? newConsoleToken();
  const distDir = options.distDir ?? (ha ? process.env.AIS_WEB_DIST : undefined);
  const consoleEvents = new AbortController();
  const deps: ConsoleAppDeps = {
    consoleEventSignal: consoleEvents.signal,
    token,
    port,
    ...(isIP(host) && host !== "0.0.0.0" && host !== "::" ? { serverAddress: host } : {}),
    startedAt: Date.now(),
    allowedHosts: parseAllowedHosts(process.env.AIS_WEB_ALLOWED_HOSTS),
    ...(local?.deps ?? {}),
    ...(ha ? { ha } : {}),
    ...(hostReceiver ? { hostReceiver } : {}),
    ...(browserAuth ? { browserAuth } : {}),
    ...(distDir ? { distDir } : {}),
  };
  // One widget panel service (one cache) for the main listener and the optional widgets listener.
  const linkBase = parseWidgetsLinkBase(process.env.AIS_WIDGETS_LINK_BASE);
  if (linkBase.error) console.error(`[ais] widget links stay empty: ${linkBase.error}`);
  deps.widgets = createWidgetService(deps, linkBase.base);
  const app = createApp(deps);
  const lifecycle = new ServerLifecycle();

  // Tracks the last time ANY request hit this daemon, for idleShutdownMs
  // below. Every request counts, from every consumer (WebUI, TUI, herdr's
  // overview panel, another herdr session sharing this same daemon) - the
  // point is "is anything still using this console", not "did the caller
  // that spawned it exit".
  let lastActivityMs = Date.now();

  // Make readiness reflect a real render. With the WebUI installed, render
  // and consume the root document. Headless installs have no distDir, so
  // exercise the API app itself through its existing liveness route.
  const warmPath = distDir ? "/" : "/api/health";
  const warmResponse = await app.fetch(createConsoleWarmRequest(warmPath, port, token));
  if (warmResponse.status < 200 || warmResponse.status >= 400) {
    throw new Error(`console warm render failed with HTTP ${warmResponse.status}`);
  }
  if (distDir) {
    validateWarmHtml(await warmResponse.text(), warmResponse.headers.get("content-type") ?? "", distDir);
  } else {
    await warmResponse.arrayBuffer();
  }
  // The local console logs its session source. The portable console skips the host source probe.
  if (!ha) void import("./sessions-db/source.ts").then((m) => m.announceSessionsSource()).catch(() => undefined);
  const checkReady = async (): Promise<boolean> => {
    if (ha) {
      const response = await app.fetch(createConsoleWarmRequest("/api/status", port, token));
      await response.arrayBuffer();
      if (!response.ok) return false;
      lifecycle.markReady();
    }
    return lifecycle.isReady;
  };

  const server = Bun.serve({
    port,
    hostname: host,
    // Default is 10s, which silently killed any scan slower than that
    // ("empty reply" at exactly T+10s, observed live). Our own deadlines
    // (20-30s worker caps) are the real bound; this just has to sit above
    // them. Bun caps idleTimeout at 255.
    idleTimeout: Math.min(120, 255),
    fetch(req, bunServer) {
      lastActivityMs = Date.now();
      const finishRequest = lifecycle.beginRequest();
      if (!finishRequest) return Response.json({ ok: false, draining: true }, { status: 503 });
      // Stamp the peer address so the guard can distinguish loopback peers
      // from token-carrying remote ones when a non-loopback bind is used.
      const ip = bunServer.requestIP(req);
      (req as unknown as { __remoteAddress?: string }).__remoteAddress = ip?.address;
      (req as unknown as { __remotePort?: number }).__remotePort = ip?.port;
      const url = new URL(req.url);
      if (url.pathname === "/api/ready" && req.method === "GET") {
        if (!ha) {
          const ok = lifecycle.isReady;
          return trackResponseBody(Response.json({ ok, draining: lifecycle.isDraining }, { status: ok ? 200 : 503 }), finishRequest);
        }
        return checkReady().then((ok) => trackResponseBody(
          Response.json({ ok, draining: lifecycle.isDraining }, { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } }),
          finishRequest,
        ), (error) => {
          finishRequest();
          throw error;
        });
      }
      return Promise.resolve()
        .then(() => app.fetch(req))
        .then((response) => trackResponseBody(response, finishRequest), (error) => {
          finishRequest();
          throw error;
        });
    },
  });

  // Optional read-only widgets listener (AIS_WIDGETS_PORT). Off by default. No auth: see docs/agents/console-web.md.
  const widgetsServer = startWidgetsListener(process.env.AIS_WIDGETS_PORT, port, host, deps.widgets, lifecycle, console.error, deps.allowedHosts, !!ha);

  if (ha) {
    // Readiness continues to check the client path after this first warm request.
    void checkReady().catch(() => undefined);
  } else {
    void warmLimitsThenReady(lifecycle, deps.widgets).catch((error) => {
      console.error(`console: limits warm-up failed: ${error instanceof Error ? error.message : String(error)}`);
      lifecycle.markReady();
    });
  }

  const historicalIngest = options.managed !== false ? startConsoleHistoricalIngestFromEnv(process.env) : undefined;
  const concurrencySampler = options.managed !== false
    ? startConcurrencySampler({
        readAgents: async () => {
          const res = await app.fetch(createConsoleWarmRequest("/api/processes", port, token));
          if (!res.ok) return null;
          const body = (await res.json()) as { gateway?: import("./types.ts").GatewayAgentsDto } | null;
          return body?.gateway ?? null;
        },
        postSample: (sample) => {
          const settings = deps.ha?.storeSettings();
          return postGatewayConcurrencySample(
            sample,
            settings ? { admin: { url: settings.url, token: settings.token } } : {},
          );
        },
      })
    : undefined;

  if (options.managed !== false) {
    if (local) {
      local.startManaged();
      const actualPort = server.port ?? port;
      await writeServerState({ pid: process.pid, port: actualPort, token, startedAt: new Date().toISOString() });
    }
    // A detached daemon still belongs to the SPAWNING terminal's process
    // group until it exits; when that terminal/pty closes, SIGHUP takes the
    // daemon down with it (observed live: server "mysteriously" dying every
    // time a launching TUI/browser session ended). Ignoring HUP here is
    // what actually makes `ais web start`'s child survive its parent's
    // whole session.
    process.on("SIGHUP", () => {});
    let shutdownStarted = false;
    const finishShutdownWhenDrained = async () => {
      await lifecycle.waitForDrain();
      await historicalIngest?.stop();
      if (local) {
        await stopScanWorkers();
        await clearServerState();
      }
      process.exitCode = 0;
    };
    const shutdown = () => {
      if (shutdownStarted) return;
      shutdownStarted = true;
      lifecycle.beginDrain();
      consoleEvents.abort();
      concurrencySampler?.stop();
      void historicalIngest?.stop();
      local?.stop(true);
      void widgetsServer?.stop(false);
      // Keep HA readiness reachable while accepted requests finish.
      const stopped = ha ? lifecycle.waitForDrain().then(() => server.stop(false)) : stopServerAfterDrain(server, lifecycle);
      void stopped.then(finishShutdownWhenDrained);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);

    // idleShutdownMs: ONLY set by an implicit spawn (see ServeOptions doc).
    // An explicit `ais web start`/`--foreground`, and the k8s pod's direct
    // `ais web --serve-internal`, never pass it, so they run forever exactly
    // as before - this is opt-in per spawn, not a global behaviour change.
    if (options.idleShutdownMs && options.idleShutdownMs > 0) {
      const idleShutdownMs = options.idleShutdownMs;
      const idleTimer = setInterval(() => {
        if (isIdleTooLong(lastActivityMs, Date.now(), idleShutdownMs)) {
          clearInterval(idleTimer);
          shutdown();
        }
      }, idleCheckIntervalMs(idleShutdownMs));
      idleTimer.unref?.();
    }
  }

  return { port: server.port ?? port, token, stop: () => {
    consoleEvents.abort();
    concurrencySampler?.stop();
    void historicalIngest?.stop();
    local?.stop(false);
    void widgetsServer?.stop(true);
    server.stop(true);
  } };
}

/** All jobs that read host state or start timers belong to the local console. */
async function startLocalConsoleJobs() {
  // Daemon-side credential renewal (OAuth grants). Managed
  // runs only — tests create the bare app. AIS_AUTH_REFRESH_INTERVAL_MS=0
  // opts out entirely.
  const scheduler = new AuthRefreshScheduler(parseRefreshIntervalMs(process.env.AIS_AUTH_REFRESH_INTERVAL_MS));
  scheduler.hydrate();
  scheduler.start();
  // Daemon-managed per-identity login flows (real CLI logins with piped
  // stdio / a script PTY). AIS_AUTH_REFRESH_INTERVAL_MS=0 does not affect
  // these: a login flow is always user-initiated, never scheduled.
  // Automatic gateway apps (owner rule 29 Nov): a sign-in, a pool member, start-up and a 10-minute pass create the missing apps.
  const gatewayEnsure = new GatewayAppsEnsurer();
  const loginFlows = new LoginFlowManager({ onSignedIn: (provider, identity) => gatewayEnsure.trigger({ provider, identity }) });
  // Google One AI (Antigravity) sign-in: the console runs the OAuth code flow itself (no CLI to spawn).
  const geminiLogins = new GeminiLoginManager({ onSignedIn: (provider, identity) => gatewayEnsure.trigger({ provider, identity }) });

  // The Gemini account registry (store row): names that already hold a login join it, so no current pool member drops out. Idempotent;
  // a console with no gateway admin cannot reach the store and skips it.
  void migrateGeminiRegistry()
    .then((r) => {
      if (r.added.length + r.retired.length > 0) console.error(`gemini registry: added ${r.added.length} account(s), ${r.retired.length} as retired`);
    })
    .catch(() => undefined);

  // Daemon-side spend guard: periodic account-state cycle, cache writes for
  // the launch gate, and breach-transition session kills. The interval (and
  // kill grace) come from the machine-local spend-guard.json; the CAP never
  // comes from config — it is AUTO from AWS Budgets. AIS_SPEND_GUARD=0
  // opts the daemon out entirely (the launch gate is unaffected: it has no
  // override).
  let spendGuard: SpendGuardScheduler | undefined;
  if (process.env.AIS_SPEND_GUARD !== "0") {
    spendGuard = new SpendGuardScheduler({ config: await loadSpendGuardConfig() });
    await spendGuard.hydrate();
    spendGuard.start();
  }

  // Daemon-side swap pools: automatic limit-triggered credential swap for
  // pools with auto on, over every tool with a registered pool adapter.
  // AIS_CLAUDE_SWAP=0 (claude) or AIS_POOL_SWAP_<TOOL>=0 opts that tool out
  // (the CLI and launch check are unaffected).
  const poolSwapEnabled = (tool: string) => process.env[tool === "claude" ? "AIS_CLAUDE_SWAP" : `AIS_POOL_SWAP_${tool.toUpperCase()}`] !== "0";
  let claudeSwap: PoolSwapScheduler | undefined;
  if (allAdapters().some((a) => poolSwapEnabled(a.tool))) {
    claudeSwap = new PoolSwapScheduler({ adapters: () => allAdapters().filter((a) => poolSwapEnabled(a.tool)) });
    claudeSwap.start();
  }

  // Daemon-side push reminders for manual resets nearing expiry (7 days, 3 days,
  // 24 hours). Idle until a browser subscribes; AIS_RESET_PUSH=0 opts out.
  let resetExpiryPush: ResetExpiryNotifier | undefined;
  if (process.env.AIS_RESET_PUSH !== "0") {
    // Imported here, not at the top: every ais command loads this module.
    const { ResetExpiryNotifier } = await import("./reset-expiry-push.ts");
    const { readPoolThresholds, readPoolResetReview } = await import("./gateway-pool-reset.ts");
    resetExpiryPush = new ResetExpiryNotifier({
      scanLimits: () => runScanIsolated("limits", { maxAgeS: 45 }, 45_000),
      scanPoolThresholds: readPoolThresholds,
      reviewPoolReset: readPoolResetReview,
    });
    resetExpiryPush.start();
  }

  return {
    deps: { authRefresh: scheduler, spendGuard, claudeSwap, resetExpiryPush, loginFlows, geminiLogins, gatewayEnsure },
    startManaged() {
      startModelPriceRefresh();
      warmUsageCaches();
      gatewayEnsure.start();
    },
    stop(managed: boolean) {
      stopUsageSnapshotSampler();
      scheduler.stop();
      spendGuard?.stop();
      claudeSwap?.stop();
      resetExpiryPush?.stop();
      loginFlows.stop();
      geminiLogins.stop();
      if (managed) gatewayEnsure.stop();
    },
  };
}

/** Starts the widgets-only listener when AIS_WIDGETS_PORT is valid. A bad value logs an error and starts nothing; the main server is not affected. */
export function startWidgetsListener(
  raw: string | undefined,
  mainPort: number,
  host: string,
  widgets: Parameters<typeof widgetsListenerFetch>[0],
  lifecycle: ServerLifecycle,
  log: (line: string) => void = console.error,
  allowedHosts: ReadonlySet<string> = new Set(),
  portable = false,
): { stop(closeActiveConnections?: boolean): Promise<void> } | undefined {
  const parsed = parseWidgetsPort(raw, mainPort);
  if (parsed.error) {
    log(`[ais] widgets listener not started: ${parsed.error}`);
    return undefined;
  }
  if (parsed.port === undefined) return undefined;
  try {
    return Bun.serve({
      port: parsed.port,
      hostname: host,
      idleTimeout: 120,
      async fetch(req) {
        const finishRequest = lifecycle.beginRequest();
        if (!finishRequest) return Response.json({ ok: false, draining: true }, { status: 503 });
        try {
          return trackResponseBody(await widgetsListenerFetch(widgets, req, allowedHosts, portable), finishRequest);
        } catch (error) {
          finishRequest();
          throw error;
        }
      },
      error() {
        return Response.json({ error: "internal error" }, { status: 500 });
      },
    });
  } catch (error) {
    log(`[ais] widgets listener not started: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** Best-effort discovery of the built WebUI dist relative to wherever this
 * code is running from: a dev checkout (probed relative to this module),
 * an explicit override, or an installed copy at ~/.ais/web/dist (the
 * installed ais binary has no repo layout around it, so `install:shims`
 * style setups copy apps/web/dist there). */
export function findDistDir(): string | undefined {
  const candidates = (consoleHaEnabled() ? [process.env.AIS_WEB_DIST] : [
    process.env.AIS_WEB_DIST,
    join(import.meta.dir, "..", "..", "apps", "web", "dist"),
    join(import.meta.dir, "..", "..", "..", "apps", "web", "dist"),
    join(consoleWebDir(), "dist"),
    // The historical installed-copy location, kept as a final fallback even
    // when AIS_WEB_STATE_DIR relocates consoleWebDir(): the dist dir is
    // install-time STATIC ASSETS, not daemon state, and an override (e.g.
    // someone experimenting with the pod's isolation on the host) must not
    // blind an installed binary's WebUI discovery.
    join(homedir(), ".ais", "web", "dist"),
  ]).filter((p): p is string => typeof p === "string" && p.length > 0);
  for (const candidate of candidates) {
    try {
      if (existsSync(join(candidate, "index.html")) && statSync(candidate).isDirectory()) return candidate;
    } catch {
      // keep probing
    }
  }
  return undefined;
}
