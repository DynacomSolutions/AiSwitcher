import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { TOOL_CONFIGS } from "../cli/identities/resolve-tool.ts";
import { loadIdentitiesFile } from "../identities/store.ts";
import {
  DEFAULT_EXPIRY_WINDOW_HOURS,
  OAuthRefreshError,
  type FetchImpl,
  readEffectiveGrant,
  refreshIdentityOAuthGrant,
  type RefreshableTool,
} from "../identities/oauth-refresh.ts";
import { grantFingerprint, withReadErrorProbe } from "../identities/oauth-reconcile.ts";
import { isRetired } from "../identities/retired.ts";
import type { Identity } from "../identities/types.ts";
import { consoleWebDir } from "./state.ts";
import { gatewayOwnership, loadGatewayRenewal, type GatewayRenewalView } from "./gateway-renewal.ts";
import { gatewayAdminConfig } from "./gateway-apps.ts";
import { readSecretsKey } from "../cli/gateway/secrets-file.ts";
import { GATEWAY_REFRESH_TOOLS, isGatewayOwnerProcess } from "../identities/gateway-managed.ts";
import { hasMemberCopy, isMemberStoreTool } from "../identities/gateway-members.ts";
import { isStickyOwned, ownedPath } from "../identities/gateway-owned.ts";
import { folderHoldsGatewayEntry } from "../identities/gateway-routed.ts";
import { isCodexGatewayPoolDir } from "../identities/pool/gateway-pool.ts";
import { STORE_KEY_ENV } from "../gateway/home-store.ts";
import { STORE_KEY_FILE_KEY } from "../gateway/host-sync.ts";
import { OPENCODE_GATEWAY_KEY_FILE, opencodeDerivedKeyFile } from "../gateway/home-import.ts";
import { pushDerivedRow, type OwnerPushOptions } from "../gateway/owner-store-push.ts";
import { OPENCODE_CONSOLE_EXPIRY_WINDOW_HOURS, opencodeConsoleFingerprint, refreshOpencodeConsoleGrant } from "../identities/opencode-console-refresh.ts";

async function listIdentitiesFromRegistry(tool: string): Promise<Identity[]> {
  const cfg = TOOL_CONFIGS[tool as keyof typeof TOOL_CONFIGS];
  if (!cfg) return [];
  const file = await loadIdentitiesFile(cfg.identitiesJsonPath);
  return file.identities;
}

/** Daemon-side credential renewal. The refreshers here are:
 * - the OAuth refreshers (codex/claude/grok/kimi, and opencode's Console
 *   login in opencode-console-refresh.ts): proactive access-token
 *   renewal at each provider's token endpoint, written through to every
 *   store of the account per the one-credential law
 *   (src/identities/oauth-refresh.ts). These run on a cadence — inside the
 *   expiry window (default 24h) or at least once a day — and short-circuit
 *   without another endpoint call once a grant has been diagnosed revoked
 *   (re-login is the only fix; retrying would just loop).
 *
 * The scheduler runs the same work the per-identity timers do, so it may
 * run alongside them harmlessly: both write their outputs atomically.
 *
 * Failures are LOUD: every failed attempt is logged to stderr (visible in
 * the daemon's journal) and consecutive failures past ESCALATION_THRESHOLD
 * are marked escalated in the status DTO the WebUI and `ais doctor`
 * surface. Skips (nothing to do within cadence) are recorded with their
 * reason but are never failures. */

/** What a refresher tells the scheduler about one attempt. A plain string
 * is a completed refresh (the summary); `undefined` is a failure; the
 * outcome object reports a deliberate skip (nothing to do) with its
 * reason, or a completed refresh with extra detail. */
export interface RefreshOutcome {
  skipped: boolean;
  detail: string;
}

export type Refresher = (
  identity: Identity,
  context: RefresherContext,
) => Promise<string | RefreshOutcome | undefined>;

export interface RefresherContext {
  /** Manual run (CLI `ais auth refresh` / POST /api/auth/refresh): ignore
   * the cadence window and refresh regardless of remaining validity. */
  force: boolean;
  /** This target's last successful refresh (null when never). */
  lastSuccessAt: string | null;
  /** When set, the grant whose fingerprint matches was already diagnosed
   * revoked — refreshers must skip instead of hammering the endpoint. */
  revokedFingerprint?: string;
  /** Proactive window: refresh when the access token expires within this
   * many hours (AIS_AUTH_REFRESH_EXPIRY_HOURS, default 24). */
  expiryWindowHours: number;
}

function oauthRefresherFor(tool: RefreshableTool): Refresher {
  return async (identity, context) => {
    const result = await refreshIdentityOAuthGrant(tool, identity, {
      force: context.force,
      expiryWindowHours: context.expiryWindowHours,
      lastSuccessAt: context.lastSuccessAt,
      revokedFingerprint: context.revokedFingerprint,
    });
    if (result.outcome === "failed") return undefined;
    // A store read error is a loud, transient failure (lastError, failure
    // count, journal line) but never a revoked diagnosis: a plain Error
    // carries no refresh fingerprint, so nothing is pinned.
    if (result.readError) throw new Error(result.detail);
    if (result.outcome === "refreshed") return result.detail;
    return { skipped: true, detail: result.detail };
  };
}

export interface OpencodeRefresherDeps {
  fetch?: FetchImpl;
  now?: () => number;
  /** Where the derived row goes (tests: an open store); the default is the host store config of this process. */
  push?: Partial<OwnerPushOptions>;
}

/**
 * Renews the OpenCode Console grant and puts the derived Go key row (`data/opencode/ais-gateway-key.json`) straight into the
 * gateway database through the admin path, the way a kimi login is stored. The gateway reads no host file. The push runs on every
 * pass, not only after a renewal, so a failed push is retried (a no-op when the row already holds the key). Without a store
 * config in this process nothing is pushed and the detail says so.
 */
export function makeOpencodeRefresher(deps: OpencodeRefresherDeps = {}): Refresher {
  return async (identity, context) => {
    const result = await refreshOpencodeConsoleGrant(identity.name, identity.configDir, {
      force: context.force,
      expiryWindowHours: Math.max(context.expiryWindowHours, OPENCODE_CONSOLE_EXPIRY_WINDOW_HOURS),
      ...(context.revokedFingerprint ? { revokedFingerprint: context.revokedFingerprint } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    let detail = result.detail;
    const derived = await opencodeDerivedKeyFile(identity.configDir).catch(() => undefined);
    if (derived) {
      const pushed = await pushDerivedRow(`opencode/${identity.name}`, join(identity.configDir, OPENCODE_GATEWAY_KEY_FILE), derived, { root: homedir(), ...deps.push });
      if (!pushed.ok && !/no store config/.test(pushed.note)) {
        throw new Error(`OpenCode Console login ${result.outcome === "refreshed" ? "renewed" : "checked"} but the gateway database push failed (${pushed.note}); it is retried on the next pass`);
      }
      if (!pushed.ok) detail = `${detail}; not pushed to the gateway database (${pushed.note})`;
    }
    return result.outcome === "refreshed" ? detail : { skipped: true, detail };
  };
}

const REFRESHERS: Record<string, Refresher> = {
  codex: oauthRefresherFor("codex"),
  claude: oauthRefresherFor("claude"),
  grok: oauthRefresherFor("grok"),
  kimi: oauthRefresherFor("kimi"),
  // The OpenCode Console login (Go plan): OpenCode renews it only when it is used, so a host that does not run OpenCode would let
  // the 30-day grant lapse and the gateway fail. Renewed here, written back to opencode.db and pushed to the credential store.
  opencode: makeOpencodeRefresher(),
};

const OAUTH_TOOLS: ReadonlySet<string> = new Set(["codex", "claude", "grok", "kimi"]);

/** Fingerprint of the grant currently on disk for an identity (never a
 * token), or undefined when the tool has no OAuth grant or none is stored. */
async function currentGrantFingerprint(tool: string, identity: Identity): Promise<string | undefined> {
  if (tool === "opencode") return opencodeConsoleFingerprint(identity.configDir);
  if (!OAUTH_TOOLS.has(tool)) return undefined;
  try {
    // A store that exists but cannot be read may hide the newer grant, so a
    // partial read must never be taken as "the grant changed".
    const probed = await withReadErrorProbe(() => readEffectiveGrant(tool as RefreshableTool, identity));
    if (probed.readFailed) return undefined;
    const found = probed.value;
    return found?.grant.refresh_token ? grantFingerprint(found.grant) : undefined;
  } catch {
    return undefined;
  }
}

export const DEFAULT_REFRESH_INTERVAL_MS = 10 * 60_000;

/** The console's view of the gateway's PostgreSQL credential store; set it wherever the gateway runs on that store. */
export const STORE_DATABASE_ENV = "AIS_GATEWAY_STORE_DATABASE_URL";

/** Tools whose logins the gateway refreshes: the console never refreshes one of these that the store owns. */
const STORE_REFRESHED_TOOLS: ReadonlySet<string> = new Set(GATEWAY_REFRESH_TOOLS);

/**
 * Accounts ("tool/identity") the gateway renews, or undefined when that cannot be read. The set is the gateway's own list
 * of logins it keeps alive (admin GET /logins/renewal, see gateway-renewal.ts), never the credential store's rows: a row for
 * a login the gateway does not manage is a stale copy, and the console must still renew that login. Built from
 * AIS_GATEWAY_STORE_DATABASE_URL (the sign that this console runs against a gateway store); without it nothing is owned
 * (the console refreshes as before). An unreachable gateway reads as undefined, so the console stands down.
 */
export type StoreOwnership = () => Promise<Set<string> | undefined>;

export interface StoreOwnershipEnvDeps {
  env?: Record<string, string | undefined>;
  secretsPath?: string;
  loadRenewal?: () => Promise<GatewayRenewalView>;
}

/**
 * Resolves gateway ownership for this host or console.
 * Triggers gateway ownership checks (via HTTP admin `GET /logins/renewal`, failing closed when unreachable)
 * whenever ANY gateway store/admin configuration is present:
 * - `AIS_GATEWAY_STORE_DATABASE_URL` (legacy direct DB config), OR
 * - `AIS_GATEWAY_STORE_KEY` / `AIS_GATEWAY_STORE_KEY_FILE` (host HTTP store sync), OR
 * - `AIS_GATEWAY_ADMIN_URL` + `AIS_GATEWAY_ADMIN_TOKEN` (env or `~/.secrets`).
 * Only a standalone host with none of these configured returns an empty set.
 */
export function storeOwnershipFromEnv(deps: StoreOwnershipEnvDeps = {}): StoreOwnership {
  const env = deps.env ?? process.env;
  const secretsPath = deps.secretsPath;
  const loadRenewal = deps.loadRenewal ?? (() => loadGatewayRenewal({ ...(secretsPath ? { secretsPath } : {}) }));
  const gwOwned = gatewayOwnership(loadRenewal);
  if (env[STORE_DATABASE_ENV]?.trim()) return gwOwned;
  return async () => {
    const pick = async (key: string): Promise<string | undefined> =>
      env[key]?.trim() || (secretsPath !== undefined || !deps.env ? (await readSecretsKey(key, secretsPath))?.trim() : undefined) || undefined;
    const hasStoreKey = Boolean((await pick(STORE_KEY_ENV)) || (await pick(STORE_KEY_FILE_KEY)));
    const hasAdmin =
      Boolean((await pick("AIS_GATEWAY_ADMIN_URL")) && (await pick("AIS_GATEWAY_ADMIN_TOKEN"))) ||
      (!deps.env && Boolean(await gatewayAdminConfig({ ...(secretsPath ? { secretsPath } : {}) }).catch(() => undefined)));
    if (!hasStoreKey && !hasAdmin) return new Set<string>();
    return gwOwned();
  };
}

export function parseRefreshExpiryWindowHours(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_EXPIRY_WINDOW_HOURS;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_EXPIRY_WINDOW_HOURS;
  return value;
}

/** After this many consecutive failures a target is flagged escalated in the
 * status DTO (and the failure summary the CLI surfaces), so "the harvester
 * has been broken for a while" is visible instead of silent. */
export const ESCALATION_THRESHOLD = 3;

export interface RefreshStatusDto {
  tool: string;
  identity: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  /** Why the last attempt deliberately did nothing (cadence skip, revoked
   * grant awaiting re-login, API-key identity). Never a failure. */
  lastDetail: string | null;
  /** True while the pinned diagnosis for this target is "refresh token
   * revoked - re-login required"; cleared by a successful refresh or a
   * re-login (which mints a different refresh token). */
  revoked: boolean;
  consecutiveFailures: number;
  running: boolean;
}

interface RefreshEntry {
  tool: string;
  identity: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastDetail: string | null;
  /** Fingerprint of the refresh token a revoked diagnosis was pinned to
   * (null when there is no such diagnosis). A re-login mints a different
   * token, so the fingerprint no longer matches and refreshes resume. */
  revokedFingerprint: string | null;
  consecutiveFailures: number;
}

/** The actionable residue of one refresh target's state: present only while
 * the LAST attempt failed (a success clears both fields). Never carries
 * secret material: the state file stores timestamps and error text only. */
export interface RefreshFailureSummary {
  lastAttemptAt: string;
  lastError: string;
  consecutiveFailures: number;
}

function statePath(home: string = homedir()): string {
  return join(consoleWebDir(home), "auth-refresh-state.json");
}

/** Reads the persisted refresh state for one target straight from disk, for
 * CLI consumers (`ais limits`, `ais doctor`) that run outside the
 * daemon process. Undefined when there is no record, the file is unreadable,
 * or the last attempt SUCCEEDED: a failure summary exists only to explain
 * an active problem. */
export async function lastRefreshFailure(
  tool: string,
  identity: string,
  home: string = homedir(),
): Promise<RefreshFailureSummary | undefined> {
  const entry = await persistedRefreshEntry(tool, identity, home);
  if (!entry?.lastError || !entry.lastAttemptAt) return undefined;
  // Defensive: a well-formed state file never carries a stale error past a
  // newer success, but hydrating an old or hand-edited file must not invent
  // a failure either.
  if (entry.lastSuccessAt && entry.lastSuccessAt > entry.lastAttemptAt) return undefined;
  return {
    lastAttemptAt: entry.lastAttemptAt,
    lastError: entry.lastError,
    consecutiveFailures: entry.consecutiveFailures ?? 0,
  };
}

/** The full persisted refresh-state entry for one target, including the
 * pinned revoked diagnosis (fingerprint only, never a token). Unlike
 * lastRefreshFailure this survives a success — the doctor needs the revoked
 * flag even while the last error has been cleared by a re-login. */
export async function lastRefreshState(
  tool: string,
  identity: string,
  home: string = homedir(),
): Promise<{ revokedFingerprint: string | null; lastError: string | null; lastSuccessAt: string | null } | undefined> {
  const entry = await persistedRefreshEntry(tool, identity, home);
  if (!entry) return undefined;
  return {
    revokedFingerprint: entry.revokedFingerprint ?? null,
    lastError: entry.lastError ?? null,
    lastSuccessAt: entry.lastSuccessAt ?? null,
  };
}

async function persistedRefreshEntry(
  tool: string,
  identity: string,
  home: string,
): Promise<(Partial<RefreshEntry> & { tool?: string; identity?: string }) | undefined> {
  let parsed: { entries?: (Partial<RefreshEntry> & { tool?: string; identity?: string })[] };
  try {
    parsed = await Bun.file(statePath(home)).json();
  } catch {
    return undefined;
  }
  return (parsed.entries ?? []).find((candidate) => candidate.tool === tool && candidate.identity === identity);
}

export class AuthRefreshScheduler {
  private readonly entries = new Map<string, RefreshEntry>();
  private readonly inFlight = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(
    private readonly intervalMs: number,
    private readonly refreshers: Record<string, Refresher> = REFRESHERS,
    /** Injectable so tests never depend on a real on-disk registry. */
    private readonly listIdentities: (tool: string) => Promise<Identity[]> = listIdentitiesFromRegistry,
    /** Injectable so tests never read/write the real ~/.ais/web state file.
     * os.homedir() is cached from the spawn environment, so an env-var HOME
     * change at runtime does NOT isolate these writes: tests must pass an
     * explicit temp dir here (observed live: tests silently wrote the real
     * daemon's state file before this parameter existed). */
    private readonly stateHome: string = homedir(),
    /** Proactive-refresh window for the OAuth refreshers (hours before
     * access-token expiry at which a refresh runs). */
    private readonly expiryWindowHours: number = parseRefreshExpiryWindowHours(process.env.AIS_AUTH_REFRESH_EXPIRY_HOURS),
    /** Injectable so tests never read real credential stores. */
    private readonly fingerprintOf: (tool: string, identity: Identity) => Promise<string | undefined> = currentGrantFingerprint,
    /** Injectable so tests never reach a database. */
    private readonly storeOwned: StoreOwnership = storeOwnershipFromEnv({ secretsPath: join(stateHome, ".secrets") }),
  ) {
    if (this.intervalMs > 0 && this.intervalMs < 60_000) this.intervalMs = 60_000;
  }

  get enabled(): boolean {
    return this.intervalMs > 0;
  }

  /** Best-effort restore of previous run state so a daemon restart does not
   * blank the dashboard. Missing or unparsable state is simply no state.
   * Entries written before consecutive-failure tracking default to 0. */
  hydrate(): void {
    void (async () => {
      try {
        const parsed = (await Bun.file(statePath(this.stateHome)).json()) as { entries?: Partial<RefreshEntry>[] };
        for (const entry of parsed.entries ?? []) {
          if (!entry.tool || !entry.identity) continue;
          this.entries.set(`${entry.tool}/${entry.identity}`, {
            tool: entry.tool,
            identity: entry.identity,
            lastAttemptAt: entry.lastAttemptAt ?? null,
            lastSuccessAt: entry.lastSuccessAt ?? null,
            lastError: entry.lastError ?? null,
            lastDetail: entry.lastDetail ?? null,
            revokedFingerprint: entry.revokedFingerprint ?? null,
            consecutiveFailures: entry.consecutiveFailures ?? 0,
          });
        }
      } catch {
        // No prior state; first tick will populate.
      }
    })();
  }

  private async persist(): Promise<void> {
    try {
      await mkdir(consoleWebDir(), { recursive: true });
      await Bun.write(statePath(this.stateHome), `${JSON.stringify({ entries: [...this.entries.values()] }, null, 2)}\n`);
    } catch {
      // Status persistence is best-effort; live status still works.
    }
  }

  /** Enumerates every identity that has a refresher registered. */
  async targets(): Promise<{ tool: string; identity: Identity; refresher: Refresher }[]> {
    const targets: { tool: string; identity: Identity; refresher: Refresher }[] = [];
    for (const [tool, refresher] of Object.entries(this.refreshers)) {
      try {
        // Retired identities are never refreshed: their credentials were
        // purged and a refresh must not recreate them.
        for (const identity of await this.listIdentities(tool)) {
          if (isRetired(identity)) continue;
          targets.push({ tool, identity, refresher });
        }
      } catch {
        // Registry unreadable (fresh machine): nothing to refresh yet.
      }
    }
    return targets;
  }

  /** A new login supersedes an old failure: when the grant on disk no longer
   * matches the fingerprint a revoked diagnosis was pinned to, drop the
   * diagnosis and the failure state that came with it. Runs on every path,
   * including skips (gateway-managed members always skip locally). */
  private async clearIfSuperseded(entry: RefreshEntry, identity: Identity): Promise<boolean> {
    const pinned = entry.revokedFingerprint;
    if (pinned === null) return false;
    const current = await this.fingerprintOf(entry.tool, identity);
    // The read is async: a failure pinned meanwhile (a new fingerprint) is
    // newer than what we compared against and must survive.
    if (current === undefined || current === pinned || entry.revokedFingerprint !== pinned) return false;
    entry.revokedFingerprint = null;
    entry.lastError = null;
    entry.consecutiveFailures = 0;
    return true;
  }

  /** Brings status in line with the registry (the portal calls this before
   * reading status): drops the records of identities that were deleted or
   * retired, and drops stale revoked pins so status reflects the grant
   * currently on disk. An unreadable registry prunes nothing. */
  async reconcileStale(): Promise<void> {
    let changed = false;
    const registries = new Map<string, Identity[] | undefined>();
    for (const [key, entry] of [...this.entries]) {
      if (this.inFlight.has(key)) continue;
      if (!registries.has(entry.tool)) {
        registries.set(entry.tool, await this.listIdentities(entry.tool).catch(() => undefined));
      }
      const registry = registries.get(entry.tool);
      if (!registry) continue;
      const identity = registry.find((candidate) => candidate.name === entry.identity);
      if (!identity || isRetired(identity)) {
        this.entries.delete(key);
        changed = true;
        continue;
      }
      if (entry.revokedFingerprint !== null && (await this.clearIfSuperseded(entry, identity))) changed = true;
    }
    if (changed) await this.persist();
  }

  private async runOne(tool: string, identity: Identity, refresher: Refresher, context: RefresherContext): Promise<boolean> {
    const key = `${tool}/${identity.name}`;
    const existing = this.entries.get(key);
    const entry: RefreshEntry = existing ?? {
      tool,
      identity: identity.name,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastDetail: null,
      revokedFingerprint: null,
      consecutiveFailures: 0,
    };
    this.entries.set(key, entry);
    entry.lastAttemptAt = new Date().toISOString();
    this.inFlight.add(key);
    let failed = false;
    try {
      // The gateway's credential store owns this login: refreshing here would fork its rotating refresh token, so stand down
      // (manual runs too). A store that cannot be read stands down as well: never guess.
      if (STORE_REFRESHED_TOOLS.has(tool)) {
        const owned = await this.storeOwned().catch(() => undefined);
        if (owned === undefined || owned.has(`${tool}/${identity.name}`)) {
          entry.lastError = null;
          entry.lastDetail = owned === undefined ? "gateway credential store unreachable; left to the gateway" : "renewed by the gateway (credential store)";
          return true;
        }
        // Even when storeOwned returns a set without this account, stand down if local host state
        // shows gateway ownership (sticky gateway-owned.json, gateway-routed folder/config, or member copy).
        if (!isGatewayOwnerProcess()) {
          const sticky = await isStickyOwned(tool, identity.name, ownedPath(this.stateHome)).catch(() => false);
          const routed =
            isMemberStoreTool(tool) &&
            (hasMemberCopy(tool, identity.name) ||
              folderHoldsGatewayEntry(tool, identity) ||
              (tool === "codex" && isCodexGatewayPoolDir(identity.configDir)));
          if (sticky || routed) {
            entry.lastError = null;
            entry.lastDetail = "renewed by the gateway (managed account)";
            return true;
          }
        }
      }
      await this.clearIfSuperseded(entry, identity);
      const outcome = await refresher(identity, { ...context, lastSuccessAt: entry.lastSuccessAt, revokedFingerprint: entry.revokedFingerprint ?? undefined });
      if (outcome === undefined) {
        failed = true;
        entry.consecutiveFailures += 1;
        entry.lastError = "refresh returned nothing (session not authenticated or browser unavailable)";
        entry.lastDetail = null;
      } else if (typeof outcome === "string") {
        entry.lastSuccessAt = entry.lastAttemptAt;
        entry.lastError = null;
        entry.lastDetail = outcome;
        entry.revokedFingerprint = null;
        entry.consecutiveFailures = 0;
      } else if (outcome.skipped) {
        // A deliberate skip is not a failure and must not refresh the
        // last-success stamp (the daily keep-alive floor depends on it).
        entry.lastError = null;
        entry.lastDetail = outcome.detail;
      } else {
        entry.lastSuccessAt = entry.lastAttemptAt;
        entry.lastError = null;
        entry.lastDetail = outcome.detail;
        entry.revokedFingerprint = null;
        entry.consecutiveFailures = 0;
      }
      return !failed && typeof outcome !== "undefined";
    } catch (err) {
      failed = true;
      entry.consecutiveFailures += 1;
      entry.lastError = err instanceof Error ? err.message : String(err);
      entry.lastDetail = null;
      // Pin a revoked diagnosis to the exact grant it was made against, so
      // the refresher can skip (never loop) while that token is still in
      // the store, and resume automatically once a re-login rotates it.
      if (err instanceof OAuthRefreshError && err.revoked && err.refreshFingerprint) {
        entry.revokedFingerprint = err.refreshFingerprint;
      }
      return false;
    } finally {
      this.inFlight.delete(key);
      await this.persist();
      if (failed) this.reportFailure(entry);
    }
  }

  /** Failure is LOUD: one stderr line per failed attempt (the daemon's
   * journal keeps the history), with the consecutive count and, past the
   * escalation threshold, an explicit flag. Remediation lives in the error
   * message itself.
   * Never throws: logging must not break the scheduler loop. */
  private reportFailure(entry: RefreshEntry): void {
    try {
      const escalated = entry.consecutiveFailures >= ESCALATION_THRESHOLD;
      console.error(
        `[ais auth-refresh] ${entry.tool}/${entry.identity} refresh failed ` +
          `(${entry.consecutiveFailures} consecutive${escalated ? ", ESCALATED - action needed" : ""}): ${entry.lastError}`,
      );
    } catch {
      // console.error cannot realistically throw; guard anyway.
    }
  }

  async refreshNow(tool: string, identityName: string): Promise<boolean> {
    const refresher = this.refreshers[tool];
    if (!refresher) throw new Error(`no refresh flow for tool "${tool}"`);
    const identities = await this.listIdentities(tool);
    const identity = identities.find((candidate) => candidate.name === identityName);
    if (!identity) throw new Error(`no ${tool} identity named "${identityName}"`);
    if (isRetired(identity)) {
      throw new Error(`${tool} identity "${identityName}" is retired; unretire it and log in again first`);
    }
    // Manual runs force the underlying flow past its cadence skip.
    return this.runOne(tool, identity, refresher, {
      force: true,
      lastSuccessAt: null,
      expiryWindowHours: this.expiryWindowHours,
    });
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    const targets = await this.targets();
    for (const { tool, identity, refresher } of targets) {
      if (this.stopped) return;
      await this.runOne(tool, identity, refresher, {
        force: false,
        lastSuccessAt: null,
        expiryWindowHours: this.expiryWindowHours,
      });
    }
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    // First pass shortly after boot so a fresh daemon converges without
    // waiting a full interval; cookies only need renewing every ~10m.
    const boot = setTimeout(() => {
      void this.tick();
    }, 15_000);
    boot.unref?.();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  status(): RefreshStatusDto[] {
    return [...this.entries.values()]
      .map((entry) => ({
        tool: entry.tool,
        identity: entry.identity,
        lastAttemptAt: entry.lastAttemptAt,
        lastSuccessAt: entry.lastSuccessAt,
        lastError: entry.lastError,
        lastDetail: entry.lastDetail,
        revoked: entry.revokedFingerprint !== null,
        consecutiveFailures: entry.consecutiveFailures,
        running: this.inFlight.has(`${entry.tool}/${entry.identity}`),
      }))
      .sort((a, b) => a.tool.localeCompare(b.tool) || a.identity.localeCompare(b.identity));
  }
}

export function parseRefreshIntervalMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_REFRESH_INTERVAL_MS;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_REFRESH_INTERVAL_MS;
  return value; // 0 disables auto-refresh
}
