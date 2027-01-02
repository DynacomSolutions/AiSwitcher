import { chooseBest, chooseGatewayPoolMember, DEFAULT_RESERVE_PERCENT } from "../identities/pool/ops.ts";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import type { GatewayDeps } from "./app.ts";
import type { GatewayApp } from "./types.ts";
import { GEMINI_SCOPES, geminiScopeApplies } from "./gemini-wire.ts";
import { codexCreditIdentities } from "./codex-settings.ts";
import { geminiCreditTypes } from "./gemini-settings.ts";

export { DEFAULT_RESERVE_PERCENT };

async function usageOf(deps: Pick<GatewayDeps, "usageFor">, app: GatewayApp, identity: string): Promise<PoolUsage | undefined> {
  try {
    return await deps.usageFor(app.provider, identity);
  } catch {
    return undefined; // No usage figure: allowed and counted.
  }
}

function normalisedModel(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * True when a scoped window's model names the request model id (e.g. "claude-fable-5-2"). A display name such as "Fable" matches by
 * containment. A model id such as "gemini-4-neon" matches only the same id.
 */
export function scopedModelMatches(windowModel: string, requestModel: string | undefined): boolean {
  if (requestModel === undefined) return false;
  // Gemini windows are scoped by model family (Gemini, Third-party, Argon), not by a name inside the model id.
  if (GEMINI_SCOPES.includes(windowModel)) return geminiScopeApplies(windowModel, requestModel);
  // A window named by a model id (Gemini's per-model quota: `gemini-4-neon`, `claude-sonnet-5-5`) matches that id only: the same text,
  // ignoring case and a `models/` prefix. A shorter id is never a prefix or a substring rule, so `gemini-4` does not limit `gemini-4-neon`.
  if (MODEL_ID.test(windowModel)) return bareModelId(windowModel) === bareModelId(requestModel);
  // A display name (`Fable`, `Opus 5`) matches any request model id that contains it, letters and digits only.
  const needle = normalisedModel(windowModel);
  return needle !== "" && normalisedModel(requestModel).includes(needle);
}

/** A model id as a quota window names it: lower case, hyphens, dots or colons, at least one hyphen, no spaces. A display name has none of these. */
const MODEL_ID = /^(models\/)?[a-z0-9][a-z0-9._:]*(-[a-z0-9._:]+)+$/;
const bareModelId = (id: string): string => id.trim().toLowerCase().replace(/^models\//, "");

/**
 * The reading as it applies to one request: per-model windows (a Fable weekly, say) are kept only when the request
 * model is that model, so a full Fable window never blocks Opus. Without a request model every per-model window goes.
 */
export function usageForModel(usage: PoolUsage | undefined, model: string | undefined): PoolUsage | undefined {
  if (!usage?.windows?.some((w) => w.model !== undefined)) return usage;
  return { ...usage, windows: usage.windows.filter((w) => w.model === undefined || scopedModelMatches(w.model, model)) };
}

/** Parses a window reset timestamp (ISO string or epoch seconds/ms) to epoch ms, or undefined when missing/invalid. */
export function parseResetMs(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const trimmed = v.trim();
  if (!trimmed) return undefined;
  const asNumber = Number(trimmed);
  const ms = Number.isFinite(asNumber) && /^\d+(\.\d+)?$/.test(trimmed)
    ? (asNumber > 0 ? (asNumber < 1e11 ? asNumber * 1000 : asNumber) : Number.NaN)
    : Date.parse(trimmed);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * The worst active window percent, or undefined when the reading carries no active number.
 * Windows whose `resetsAt` is at or before `nowMs` have already reset and are ignored.
 * A status alone never counts: for claude "rate-limited" means the usage
 * endpoint answered 429, not that the account is full.
 */
export function utilisationOf(usage: PoolUsage | undefined, nowMs = Date.now()): number | undefined {
  if (!usage) return undefined;
  if (usage.windows && usage.windows.length > 0) {
    const nums: number[] = [];
    for (const w of usage.windows) {
      if (typeof w.utilization !== "number" || !Number.isFinite(w.utilization)) continue;
      const resetMs = parseResetMs(w.resetsAt);
      if (resetMs !== undefined && resetMs <= nowMs) continue;
      nums.push(w.utilization);
    }
    return nums.length === 0 ? undefined : Math.max(...nums);
  }
  return typeof usage.maxUtilization === "number" && Number.isFinite(usage.maxUtilization) ? usage.maxUtilization : undefined;
}

/**
 * The figure the reserve may refuse on: a fresh reading only. A stale one (the
 * usage API stopped answering, as Anthropic's does with 429 for a full account)
 * may predate a reset, so it never blocks: the provider's own answer decides.
 */
export function reserveUtilisationOf(usage: PoolUsage | undefined, nowMs = Date.now()): number | undefined {
  return usage?.stale ? undefined : utilisationOf(usage, nowMs);
}

/**
 * The members an app may use: the pin, or every live pool member of the provider.
 * A pool app follows the live pool. A member list on an old stored row is ignored.
 */
export async function allowedMembers(
  app: GatewayApp,
  deps: Pick<GatewayDeps, "poolMembers"> & Partial<Pick<GatewayDeps, "creds">>,
): Promise<string[]> {
  if (app.target.kind === "pin") return [app.target.identity];
  const all = await deps.poolMembers(app.provider);
  const poolRoute = app.provider === "gemini" ? app.target.route : undefined;
  const routeOf = deps.creds?.geminiRouteOf;
  if (poolRoute === undefined || !routeOf || all.length === 0) return all;
  const checked = await Promise.all(
    all.map(async (name) => ((await routeOf.call(deps.creds, name).catch(() => undefined)) === poolRoute ? name : undefined)),
  );
  return checked.filter((name): name is string => name !== undefined);
}

export interface CandidatePartition {
  /** All members allowed by the app target (pin or route-filtered pool). */
  configured: string[];
  /** Members that passed the liveness probe (not logged out, blocked, retired, or unmanaged). */
  eligible: string[];
  /** Members skipped because `creds.loggedOut` reported them logged out, blocked, or unusable. */
  skipped: string[];
}

/**
 * Splits an app's allowed members into eligible candidates and skipped (logged-out/blocked/unusable) candidates.
 * Uses `.call(deps.creds, ...)` so `CredentialCache` instances keep their `this` binding.
 * Pinned apps are never filtered by `loggedOut` unless `checkPin` is explicitly requested.
 */
export async function partitionMembers(
  app: GatewayApp,
  deps: Pick<GatewayDeps, "poolMembers"> & Partial<Pick<GatewayDeps, "creds">>,
  opts: { checkPin?: boolean } = {},
): Promise<CandidatePartition> {
  const configured = await allowedMembers(app, deps);
  const loggedOut = deps.creds?.loggedOut;
  if (!loggedOut || configured.length === 0 || (app.target.kind === "pin" && !opts.checkPin)) {
    return { configured, eligible: configured, skipped: [] };
  }
  const results = await Promise.all(
    configured.map(async (name) => ({
      name,
      dead: await loggedOut.call(deps.creds, app.provider, name).catch(() => false),
    })),
  );
  const eligible: string[] = [];
  const skipped: string[] = [];
  for (const r of results) {
    if (r.dead) skipped.push(r.name);
    else eligible.push(r.name);
  }
  return { configured, eligible, skipped };
}

/** Members that selection can actually use. Keep logged-out filtering shared with pool capacity checks. */
export async function eligibleMembers(app: GatewayApp, deps: Pick<GatewayDeps, "poolMembers"> & Partial<Pick<GatewayDeps, "creds">>): Promise<string[]> {
  return (await partitionMembers(app, deps)).eligible;
}

/** The usage readings of the members an app may use, for the native limit answer (reset times), as they apply to `model`; `unfiltered` keeps every per-model window. */
export async function memberUsages(
  app: GatewayApp,
  deps: Pick<GatewayDeps, "usageFor" | "poolMembers"> & Partial<Pick<GatewayDeps, "creds">>,
  model?: string,
  unfiltered = false,
): Promise<Array<PoolUsage | undefined>> {
  let names: string[];
  try {
    names = await eligibleMembers(app, deps);
  } catch {
    return [];
  }
  return Promise.all(names.map(async (n) => (unfiltered ? await usageOf(deps, app, n) : usageForModel(await usageOf(deps, app, n), model))));
}

/**
 * True when a full member can still serve a request because the provider draws purchased credits past the plan windows and the
 * member has credits available. Credits count only for a FULL window (100% or more), never for a member that is merely over the
 * app's reserve. Gemini: the owner setting `enabledCreditTypes` must allow a credit type. Codex: the owner setting
 * `creditIdentities` must name this identity (`identity` is required; without it a Codex member is never covered). Without the
 * setting a full member stays refused.
 */
export function creditsCoverFullWindow(app: GatewayApp, usage: PoolUsage | undefined, nowMs = Date.now(), identity?: string): boolean {
  const util = reserveUtilisationOf(usage, nowMs);
  if (util === undefined || util < 100 || usage?.extraUsage?.available !== true) return false;
  if (app.provider === "gemini") return geminiCreditTypes().length > 0;
  if (app.provider === "codex") return identity !== undefined && codexCreditIdentities().includes(identity);
  return false;
}

/** Per-app round-robin cursor storing the last picked member name for gateway pool selection. */
export type PoolRoundRobinState = Map<string, string>;

function pickRoundRobin(
  configured: string[],
  rows: Array<{ name: string; usage?: PoolUsage }>,
  reserve: number,
  state: PoolRoundRobinState,
  key: string,
): string | undefined {
  const below = Math.min(reserve, 99.999);
  const eligible = rows.filter((r) => r.usage?.status === "live" && r.usage.maxUtilization !== undefined && r.usage.maxUtilization < below);
  if (eligible.length === 0) return undefined;
  const last = state.get(key);
  let chosen: string | undefined;
  if (last !== undefined) {
    const lastIdx = configured.indexOf(last);
    if (lastIdx >= 0) {
      const eligibleNames = new Set(eligible.map((r) => r.name));
      for (let step = 1; step <= configured.length; step++) {
        const candidate = configured[(lastIdx + step) % configured.length]!;
        if (eligibleNames.has(candidate)) {
          chosen = candidate;
          break;
        }
      }
    }
  }
  chosen ??= chooseBest(eligible, { belowPercent: below, requireKnown: true });
  if (chosen) state.set(key, chosen);
  return chosen;
}

/**
 * Pinned: the identity, unless its worst window is at or over the reserve.
 * Pool: with a valid `prefer` (session affinity), keeps that member while it passes every eligibility check.
 * Otherwise, when `roundRobin` is provided, round-robins across eligible members with known utilisation below
 * the reserve (starting from the least-used member); if none have known headroom below the reserve, falls back
 * to `chooseGatewayPoolMember` (credit-covered full members, `allowFull`, unknown usage).
 * A per-model window counts only for a request for that model.
 * A member whose login is known-dead is never a candidate, on either path, so a streamed body (no failover) never lands on it.
 */
export async function pickIdentity(
  app: GatewayApp,
  deps: Pick<GatewayDeps, "usageFor" | "poolMembers"> & Partial<Pick<GatewayDeps, "creds" | "now">>,
  exclude?: string | ReadonlySet<string>,
  model?: string,
  allowFull = false,
  prefer?: string,
  roundRobin?: PoolRoundRobinState,
): Promise<{ identity: string } | { reject: "reserve" | "no-headroom" | "no-identities" | "login-dead" }> {
  const reserve = app.reservePercent ?? DEFAULT_RESERVE_PERCENT;
  const nowMs = deps.now ? deps.now().getTime() : Date.now();
  if (app.target.kind === "pin") {
    if (!allowFull || reserve < 100) {
      const pinned = usageForModel(await usageOf(deps, app, app.target.identity), model);
      const util = reserveUtilisationOf(pinned, nowMs);
      if (util !== undefined && util >= reserve && !creditsCoverFullWindow(app, pinned, nowMs, app.target.identity)) return { reject: "reserve" };
    }
    return { identity: app.target.identity };
  }
  const { configured, eligible } = await partitionMembers(app, deps);
  // Nothing configured at all (as opposed to every member being logged out or full): say so.
  if (configured.length === 0) return { reject: "no-identities" };
  let names = eligible;
  if (names.length === 0) return { reject: "login-dead" };
  const skip = typeof exclude === "string" ? new Set([exclude]) : exclude;
  if (skip && skip.size > 0) names = names.filter((n) => !skip.has(n));
  const rows = await Promise.all(
    names.map(async (name) => {
      const usage = usageForModel(await usageOf(deps, app, name), model);
      const util = reserveUtilisationOf(usage, nowMs);
      return { name, usage: util === undefined ? undefined : ({ status: "live", maxUtilization: util, capturedAt: "", ...(usage?.extraUsage ? { extraUsage: usage.extraUsage } : {}) } as PoolUsage) };
    }),
  );
  const options = { reservePercent: reserve, allowFull, canUseCredits: (usage: PoolUsage, name: string) => creditsCoverFullWindow(app, usage, nowMs, name) };
  // Session affinity (affinity.ts): the preferred member stays when it passes the same test as any other member (it is in `names`, so it is
  // configured, not logged out and not excluded; its figure is below the reserve, or credits cover a full window, or it has no fresh figure and no other member has room).
  // Headroom elsewhere is never a reason to leave it. A FULL member (100% or more) is the one exception: the normal pick spends credits
  // or `allowFull` only when no member has plan room, so a full preferred member stays only when no other member is below the reserve.
  // Anything else falls through to round-robin (or least-used when `roundRobin` is not provided).
  if (prefer !== undefined) {
    const own = rows.find((r) => r.name === prefer);
    if (own) {
      // A full member, and a member with no fresh figure (never read, or stale: for Claude a stale reading often means a 429), stay only
      // while no other member has a known figure below the reserve.
      const full = (own.usage?.maxUtilization ?? -1) >= 100;
      const roomElsewhere = (full || own.usage === undefined) && chooseBest(rows, { belowPercent: Math.min(reserve, 99.999), requireKnown: true }) !== undefined;
      if (!roomElsewhere && chooseGatewayPoolMember([own], options) === prefer) return { identity: prefer };
    }
  }
  const rrKey = `${app.provider}:${app.name}`;
  const identity = (roundRobin ? pickRoundRobin(configured, rows, reserve, roundRobin, rrKey) : undefined) ?? chooseGatewayPoolMember(rows, options);
  return identity ? { identity } : { reject: "no-headroom" };
}
