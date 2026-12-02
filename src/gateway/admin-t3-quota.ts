import type { Hono } from "hono";
import type { AdminLimitRow } from "./admin.ts";
import type { GatewayProvider } from "./types.ts";

/**
 * The T3 Code Usage -> Limits source for Gemini (docs/agents/gateway.md, "T3 Limits tab for Gemini").
 *
 * T3 0.1.13 has no reader for Antigravity limits, and the Gemini instance is an ACP entry, so T3 cannot ask the CLI. T3 does have a
 * generic `http` usage limit source: it sends `GET <url>` with `Authorization: Bearer <key>` and reads `{version: 1, accounts: [...]}`
 * (`HttpQuotaResponse`, at most 1 MiB, 10 s). This route answers that shape from the same cached readings as `GET /limits`.
 *
 * Reduced view: a label, the 5-hour and weekly windows (used percent, reset time) and the T3 instance the account belongs to.
 * No hold, error text, credit balance, member name of the pool or login detail. A login with no figure gives no account (never a zero).
 */

export const T3_QUOTA_PATH = "/t3/quota";

/** The Gemini rows this view reads, in the form `GET /limits` builds them. */
type QuotaRow = Pick<AdminLimitRow, "provider" | "identity" | "poolMember" | "windows" | "status">;

interface QuotaWindow {
  id: "five-hour" | "seven-day";
  kind: "session" | "weekly";
  label: string;
  usedPercent: number;
  resetsAt?: string;
}

export interface QuotaAccount {
  id: string;
  label: string;
  providerInstanceId: string;
  windows: QuotaWindow[];
}

export interface T3QuotaBody {
  version: 1;
  accounts: QuotaAccount[];
}

/** The two windows Gemini shows: the 5-hour limit and the weekly limit, in this order. */
const WINDOWS = [
  { id: "five-hour", kind: "session", label: "5-hour" },
  { id: "seven-day", kind: "weekly", label: "Weekly" },
] as const;

/** The pool's own identity name and the T3 instance ids of a Gemini login and of the pool (`planT3Instances`, the `-acp` form). */
const POOL = "agent-pool";
const POOL_INSTANCE = "t3-gemini-pool-acp";
const identityInstance = (identity: string): string => `t3-gemini-${identity}-acp`;

function windowsOf(row: QuotaRow): QuotaWindow[] {
  if (row.status !== "live" && row.status !== "rate-limited") return [];
  const out: QuotaWindow[] = [];
  for (const spec of WINDOWS) {
    // One window per label. Google's own Gemini buckets carry the scope "Gemini" (gemini-quota.ts); a third-party or per-model window is never part of this view.
    const w = (row.windows ?? []).find((x) => x.label === spec.id && (x.model === undefined || x.model === "Gemini") && Number.isFinite(x.utilization));
    if (!w) continue;
    const resets = w.resetsAt !== undefined && Number.isFinite(Date.parse(w.resetsAt)) ? new Date(w.resetsAt).toISOString() : undefined;
    out.push({ ...spec, usedPercent: Math.min(100, Math.max(0, w.utilization)), ...(resets ? { resetsAt: resets } : {}) });
  }
  return out;
}

const peak = (windows: readonly QuotaWindow[]): number => Math.max(0, ...windows.map((w) => w.usedPercent));

/**
 * The T3 quota body of the Gemini rows. Each login with a figure is one account. The pool is one account too: it shows the windows
 * of the member the pool would use first (the one with the most room), because the pool has no figure of its own and the gateway
 * tries that member first. A pool with no member that has a figure gives no account.
 */
export function geminiQuotaBody(rows: readonly QuotaRow[]): T3QuotaBody {
  const gemini = rows.filter((r) => r.provider === "gemini" && r.identity !== POOL);
  const accounts: QuotaAccount[] = [];
  const members: QuotaAccount[] = [];
  for (const row of [...gemini].sort((a, b) => (a.identity < b.identity ? -1 : 1))) {
    const windows = windowsOf(row);
    if (windows.length === 0) continue;
    const account: QuotaAccount = { id: row.identity, label: row.identity, providerInstanceId: identityInstance(row.identity), windows };
    accounts.push(account);
    // A pinned app lists its login even when it is not in the pool: only a pool member counts for the pool account.
    if (row.poolMember !== false) members.push(account);
  }
  const best = [...members].sort((a, b) => peak(a.windows) - peak(b.windows) || (a.id < b.id ? -1 : 1))[0];
  if (best) accounts.push({ id: POOL, label: "Pool", providerInstanceId: POOL_INSTANCE, windows: best.windows });
  return { version: 1, accounts };
}

export interface T3QuotaDeps {
  /** False when the gateway has no limits source (the route then answers 404, as `GET /limits` does). */
  enabled(): boolean;
  /** The limits rows of one provider, the cached readings. */
  rows(provider: GatewayProvider): Promise<QuotaRow[]>;
  err(status: 400 | 404, message: string): Response;
}

/** `GET /t3/quota?provider=gemini`. Gemini is the only provider: the other T3 drivers read their own limits. */
export function registerT3QuotaAdmin(hono: Hono, deps: T3QuotaDeps): void {
  hono.get(T3_QUOTA_PATH, async (c) => {
    if (!deps.enabled()) return deps.err(404, "limits data is not available");
    const provider = c.req.query("provider") ?? "gemini";
    if (provider !== "gemini") return deps.err(400, "only provider=gemini is served");
    return c.json(geminiQuotaBody(await deps.rows("gemini")), 200, { "cache-control": "no-store" });
  });
}
