import type { SQL } from "bun";

/**
 * Transaction-local PostgreSQL and TimescaleDB planner guards for scans over the
 * `gateway_usage` hypertable (including compressed chunks).
 *
 * Uses `pg_settings` + `set_config(name, 'off', true)` so:
 *  - every change is strictly transaction-local (`is_local = true`, transaction-pooler safe,
 *    classified as `"other"` by `pg-statement-class.ts`),
 *  - plain PostgreSQL (without TimescaleDB) and any TimescaleDB version that lacks one of the
 *    GUCs succeed without `unrecognized configuration parameter` errors,
 *  - `timescaledb.enable_columnarscan` is deliberately NOT touched (disabling it would skip
 *    compressed rows).
 *
 * Disables:
 *  - `jit`: LLVM JIT compilation on wide CTE/hypertable plans,
 *  - `timescaledb.enable_vectorized_aggregation`: TimescaleDB 2.29.2 PG17 SIGSEGV in compressed-chunk
 *    vectorized aggregate scans,
 *  - `timescaledb.enable_columnar_scan_filter_pushdown`: TimescaleDB 2.29.2 PG17 SIGSEGV in
 *    compressed-chunk filter pushdown scans.
 */
export const HYPERTABLE_SCAN_GUARDS_SQL = `SELECT set_config(name, 'off', true)
  FROM pg_settings
  WHERE name IN (
    'jit',
    'timescaledb.enable_vectorized_aggregation',
    'timescaledb.enable_columnar_scan_filter_pushdown'
  )`;

/** Applies the transaction-local hypertable scan guards inside an active transaction `tx`. */
export async function disableUnsafeHypertableOptimisations(tx: SQL): Promise<void> {
  await tx.unsafe(HYPERTABLE_SCAN_GUARDS_SQL);
}
