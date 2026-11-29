import type { ToolLimitResult } from "../../cli/limits/types.ts";
import type { Identity } from "../types.ts";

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

const headroom = (r: ToolLimitResult): number => 100 - Math.max(...r.windows.map((w) => w.usedPercent));

/**
 * The member the gateway tries first: the live one with the most headroom (select.ts). Display only: the gateway chooses again for
 * every request. Undefined when no member has a figure, so the pool never names a member it knows nothing about.
 */
export function geminiPoolActive(memberRows: readonly ToolLimitResult[]): string | undefined {
  let best: ToolLimitResult | undefined;
  for (const r of memberRows) {
    if (r.status === "unavailable" || r.windows.length === 0) continue;
    if (best === undefined || headroom(r) > headroom(best)) best = r;
  }
  return best?.identity.name;
}

/**
 * The limits row of the Gemini pool, built from the member rows of the gateway (`GET /limits?provider=gemini`). Its windows are the
 * members' own, so the row never carries a figure of its own (the row of a mirrored claude or codex pool does the same): it lists
 * every member, and the report prints a pointer. No member rows: no pool row (a pool with no member is not a pool).
 */
export function geminiPoolRow(rows: readonly ToolLimitResult[]): ToolLimitResult | undefined {
  const members = rows.filter((r) => r.toolName === "gemini" && r.identity.name !== GEMINI_POOL_NAME);
  if (members.length === 0) return undefined;
  const names = [...new Set(members.map((r) => r.identity.name))].sort();
  const active = geminiPoolActive(members);
  const capturedAt = members.map((r) => r.capturedAt).filter((c): c is string => c !== undefined).sort().at(-1);
  return {
    toolName: "gemini",
    provider: "google",
    identity: geminiPoolIdentity(names, active),
    gatewayManaged: true,
    windows: [],
    status: "unavailable",
    error: active !== undefined ? `pool: limits come from its members (the gateway tries ${active} first)` : "pool: limits come from its members (none has a figure yet)",
    ...(capturedAt ? { capturedAt } : {}),
  };
}

/** `rows` with the pool row added once (and no other change). A row list that already has the pool row is returned as it is. */
export function withGeminiPoolRow(rows: ToolLimitResult[]): ToolLimitResult[] {
  if (rows.some((r) => r.toolName === "gemini" && r.identity.name === GEMINI_POOL_NAME)) return rows;
  const pool = geminiPoolRow(rows);
  return pool ? [...rows, pool] : rows;
}
