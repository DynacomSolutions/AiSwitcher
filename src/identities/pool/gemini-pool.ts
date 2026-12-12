import type { ToolLimitResult } from "../../cli/limits/types.ts";
import type { Identity } from "../types.ts";
import type { PoolUsage } from "./adapter.ts";
import { chooseGatewayPoolMember } from "./ops.ts";

/**
 * The Gemini `agent-pool`: a derived pool, never stored.
 *
 * The other providers keep a pool as a registry record (an identity with `swapPool`) and a `PoolAdapter` that moves
 * credentials between a member vault and a pool folder. Gemini has neither a registry file nor a pool folder: no CLI reads a login
 * from disk (the T3 ACP instance and every client go through the gateway app `agents-gemini`), and the gateway reads each member's
 * grant in place (`<member store>/gemini/<identity>/antigravity.json`, one logical token per identity,
 * src/identities/gemini-grant.ts). So a swap has nothing to copy, and a copy would fork the refresh token.
 *
 * The pool is therefore the set of eligible Gemini logins (`geminiPoolMemberNames` in src/gateway/credentials.ts, the same list
 * the gateway pool app offers), named `agent-pool` like the other providers' pools. This module holds only the pure part: the
 * name, the pool identity and the limits row. The members are read where they are needed (the console registries, the pools
 * usage, the gateway limits rows), so the pool can never drift from what the gateway serves.
 */

export const GEMINI_POOL_NAME = "agent-pool";

/** The pool as an identity record with `swapPool`, the shape every surface already understands. `configDir` is empty: the pool has no folder. */
export function geminiPoolIdentity(members: readonly string[], active?: string): Identity {
  return {
    name: GEMINI_POOL_NAME,
    label: GEMINI_POOL_NAME,
    configDir: "",
    swapPool: { accounts: [...members], ...(active !== undefined ? { active } : {}) },
  };
}

/** True when a hold or a revoked login keeps the whole member out of the gateway's choice. A hold for one model or one family leaves the member in. */
function memberBlocked(r: ToolLimitResult, nowMs: number): boolean {
  if (r.loginRevoked) return true;
  return (r.holds ?? []).some((h) => h.model === undefined && h.family === undefined && Date.parse(h.until) > nowMs);
}

/**
 * Rank eligible members with the gateway's reserve and fallback rules.
 * The pool display uses the default reserve because it has no app or request model.
 */
export function geminiPoolActive(memberRows: readonly ToolLimitResult[], nowMs: number = Date.now(), reservePercent?: number): string | undefined {
  const rows = memberRows.filter((r) => !memberBlocked(r, nowMs)).map((row) => {
    // The local omp allowance is for the account display. The gateway router does not use it.
    const usage: PoolUsage | undefined = row.status === "live" && !row.geminiUltra && row.windows.length > 0 ? {
      status: "live",
      capturedAt: row.capturedAt ?? "",
      maxUtilization: Math.max(...row.windows.map((w) => w.usedPercent)),
      ...(row.extraUsage ? { extraUsage: row.extraUsage } : {}),
    } : undefined;
    return { name: row.identity.name, usage };
  });
  return chooseGatewayPoolMember(rows, {
    reservePercent, canUseCredits: (usage) => usage.extraUsage?.enabled === true && usage.extraUsage.available,
  });
}

/**
 * The limits row of the Gemini pool, built from the Gemini rows of the gateway (`GET /limits?provider=gemini`). That answer lists the
 * pool members AND the identity of every active pinned app, so a row alone does not make a member: a blocked or retired login with a
 * pin would show. The gateway marks each row (`gatewayPoolMember`) and only the marked rows are members.
 *
 * An older gateway marks nothing. Then `localMembers` (the member store of this host, `geminiPoolMemberNames`) decides, and without
 * it the row lists no member and says why. Its windows are the members' own, so the row never carries a figure of its own (the row
 * of a mirrored claude or codex pool does the same). No Gemini row at all: no pool row.
 */
export function geminiPoolRow(rows: readonly ToolLimitResult[], localMembers?: readonly string[], nowMs: number = Date.now(), reservePercent?: number): ToolLimitResult | undefined {
  const gemini = rows.filter((r) => r.toolName === "gemini" && r.identity.name !== GEMINI_POOL_NAME);
  if (gemini.length === 0) return undefined;
  const marked = gemini.some((r) => r.gatewayPoolMember !== undefined);
  const local = localMembers ? new Set(localMembers) : undefined;
  const members = marked ? gemini.filter((r) => r.gatewayPoolMember === true) : local ? gemini.filter((r) => local.has(r.identity.name)) : [];
  const names = [...new Set(members.map((r) => r.identity.name))].sort();
  const active = geminiPoolActive(members, nowMs, reservePercent);
  const capturedAt = members.map((r) => r.capturedAt).filter((c): c is string => c !== undefined).sort().at(-1);
  const error = names.length === 0
    ? marked || (local !== undefined && local.size > 0) ? "pool: no member in the gateway pool" : "pool: this gateway does not say which logins are pool members (older version)"
    : active !== undefined ? `pool: limits come from its members (the gateway tries ${active} first)` : "pool: limits come from its members (no member is available)";
  return {
    toolName: "gemini",
    provider: "google",
    identity: geminiPoolIdentity(names, active),
    gatewayManaged: true,
    windows: [],
    status: "unavailable",
    error,
    ...(capturedAt ? { capturedAt } : {}),
  };
}

/** `rows` with the pool row added once (and no other change). A row list that already has the pool row is returned as it is. */
export function withGeminiPoolRow(rows: ToolLimitResult[], localMembers?: readonly string[]): ToolLimitResult[] {
  if (rows.some((r) => r.toolName === "gemini" && r.identity.name === GEMINI_POOL_NAME)) return rows;
  const pool = geminiPoolRow(rows, localMembers);
  return pool ? [...rows, pool] : rows;
}
