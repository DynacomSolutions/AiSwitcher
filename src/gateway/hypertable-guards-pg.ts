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
 *    compressed-chunk filter pushdown scans,
 *  - `timescaledb.enable_bulk_decompression`: TimescaleDB 2.29.2 PG17 SIGSEGV in compressed-chunk
 *    1000-row batch decompression (forces row-at-a-time decompression, identical results).
 */
export const HYPERTABLE_SCAN_GUARDS_SQL = `SELECT set_config(name, 'off', true)
  FROM pg_settings
  WHERE name IN (
    'jit',
    'timescaledb.enable_vectorized_aggregation',
    'timescaledb.enable_columnar_scan_filter_pushdown',
    'timescaledb.enable_bulk_decompression'
  )`;

/** Applies the transaction-local hypertable scan guards inside an active transaction `tx`. */
export async function disableUnsafeHypertableOptimisations(tx: SQL): Promise<void> {
  await tx.unsafe(HYPERTABLE_SCAN_GUARDS_SQL);
}

/**
 * Runs `fn` with `HYPERTABLE_SCAN_GUARDS_SQL` applied transaction-locally.
 * Detects an active Bun `TransactionSQL` via `.savepoint` (since `TransactionSQL.begin` throws
 * `ERR_POSTGRES_INVALID_TRANSACTION_STATE`) or an explicit `inTransaction` flag.
 */
export async function withHypertableScanGuards<T>(
  sql: SQL,
  fn: (handle: SQL) => Promise<T>,
  opts: { inTransaction?: boolean } = {},
): Promise<T> {
  const inTx = opts.inTransaction ?? typeof (sql as { savepoint?: unknown }).savepoint === "function";
  if (!inTx && typeof (sql as { begin?: unknown }).begin === "function") {
    return await sql.begin(async (tx) => {
      await disableUnsafeHypertableOptimisations(tx as unknown as SQL);
      return await fn(tx as unknown as SQL);
    });
  }
  if (typeof (sql as { unsafe?: unknown }).unsafe === "function") {
    await disableUnsafeHypertableOptimisations(sql);
  }
  return await fn(sql);
}
