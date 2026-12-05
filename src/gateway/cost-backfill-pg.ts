import type { SQL } from "bun";
import type { GatewayProvider } from "./types.ts";
import { estimateCost } from "./usage.ts";

/**
 * Prices the stored ledger rows that have tokens and no cost, from their tokens and the CURRENT price table.
 *
 * Owner rule (5 December 2026): every model is priced at the vendor's API list price, so a request that was stored without a cost (its model
 * had no price when it ran) gets one now. The cost stays an ESTIMATE. Real spend is never stored in `est_cost_usd`, and a row that already
 * has a cost is not touched. Rows whose model is still unpriced stay NULL and count as unpriced.
 *
 * The project rollup stores `est_cost_usd` per day, so after rows change the state of each zone is rewound to the day before the oldest
 * changed row and marked incomplete. The leader then rolls those days up again (the same method as migration 0037).
 */
export interface CostBackfillResult {
  /** Ledger rows that received a cost. */
  updated: number;
  /** Groups of (provider, model) that still have no price. */
  stillUnpriced: Array<{ provider: string; model: string; requests: number }>;
  /** Oldest changed row, or null when nothing changed. */
  oldest: string | null;
}

const COMPONENTS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

/** USD per token component for one model, found by pricing one million tokens of each component (the cost is linear). */
export function ratesFor(provider: GatewayProvider, model: string): [number, number, number, number] | undefined {
  const rates: number[] = [];
  for (const field of COMPONENTS) {
    const counts = { model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, [field]: 1_000_000 };
    const cost = estimateCost(provider, counts);
    if (cost === undefined) return undefined;
    rates.push(cost / 1_000_000);
  }
  return rates as [number, number, number, number];
}

export async function backfillNullCosts(sql: SQL): Promise<CostBackfillResult> {
  const groups = (await sql`
    SELECT provider, model, COUNT(*) AS requests, MIN(ts) AS oldest
    FROM gateway_usage
    WHERE est_cost_usd IS NULL AND status = 'ok' AND model IS NOT NULL AND model <> ''
      AND COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) > 0
    GROUP BY provider, model`) as Array<{ provider: string; model: string; requests: unknown; oldest: unknown }>;
  const result: CostBackfillResult = { updated: 0, stillUnpriced: [], oldest: null };
  let oldest: Date | undefined;
  for (const g of groups) {
    const provider = String(g.provider) as GatewayProvider;
    const model = String(g.model);
    const rates = ratesFor(provider, model);
    if (!rates) {
      result.stillUnpriced.push({ provider, model, requests: Number(g.requests) });
      continue;
    }
    const done = await sql`
      UPDATE gateway_usage SET est_cost_usd =
        (COALESCE(input_tokens, 0) * ${rates[0]}::float8 + COALESCE(output_tokens, 0) * ${rates[1]}::float8
         + COALESCE(cache_read_tokens, 0) * ${rates[2]}::float8 + COALESCE(cache_write_tokens, 0) * ${rates[3]}::float8)
      WHERE est_cost_usd IS NULL AND status = 'ok' AND provider = ${provider} AND model = ${model}
        AND COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_write_tokens, 0) > 0`;
    result.updated += Number((done as { count?: number }).count ?? 0);
    const ts = g.oldest instanceof Date ? g.oldest : new Date(String(g.oldest));
    if (!Number.isNaN(ts.getTime()) && (!oldest || ts < oldest)) oldest = ts;
  }
  if (oldest && result.updated > 0) {
    result.oldest = oldest.toISOString();
    await sql`
      UPDATE gateway_usage_projects_state
      SET rolled_through = LEAST(rolled_through, ((${result.oldest}::timestamptz AT TIME ZONE zone)::date - 1)), complete = false`;
  }
  return result;
}
