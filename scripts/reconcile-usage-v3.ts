#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { gunzipSync } from "node:zlib";
import { SQL } from "bun";
import { authoriseHistoricalWriter, rewindProjectsState } from "../src/gateway/historical-ledger-pg.ts";

/**
 * Audited, idempotent, non-destructive Postgres reconciliation backfill runner (v3).
 *
 * Applies NDJSON (plain or .gz) reconciliation manifests to `gateway_usage`:
 *   - deactivate: sets `historical_active = false` (never removes rows)
 *   - reprice: updates `est_cost_usd` (and `cache_write_1h_tokens` when present)
 *   - attribute_historical: updates `project` on matching historical rows
 *   - attribute_gateway: updates `project` (and optionally `est_cost_usd`) on non-historical rows
 *     with 1-to-1 `(tableoid, ctid)` matching per microsecond tuple
 *
 * Defaults to `--dry-run`. In `--apply` mode, creates one `gateway_usage_history_repairs` record
 * (`reconcile_version = 15`), runs batched transactions under `authoriseHistoricalWriter(tx)` and
 * `ais.history_repair_id`, and rewinds `gateway_usage_projects_state` at the end.
 */

export const RECONCILE_V3_VERSION = 15;
export const DEFAULT_BATCH_SIZE = 5000;

export interface DeactivateOp {
  op: "deactivate";
  ts: string;
  historicalKey: string;
  reason: string;
}

export interface RepriceOp {
  op: "reprice";
  ts: string;
  historicalKey: string;
  estCostUsd: number;
  cacheWrite1hTokens?: number;
}

export interface AttributeHistoricalOp {
  op: "attribute_historical";
  ts: string;
  historicalKey: string;
  project: string;
}

export interface AttributeGatewayOp {
  op: "attribute_gateway";
  tsUs: number;
  provider: string;
  identity: string;
  app: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  project: string;
  estCostUsd?: number;
}

export type ReconcileOp = DeactivateOp | RepriceOp | AttributeHistoricalOp | AttributeGatewayOp;
export type OpKind = ReconcileOp["op"];

export interface CliOptions {
  manifest: string;
  apply: boolean;
  batchSize: number;
  databaseUrl?: string;
}

export interface OpStats {
  ops: number;
  matched: number;
  unmatched: number;
  usdBefore: number;
  usdAfter: number;
  usdDelta: number;
}

export interface ReconcileSummary {
  mode: "dry-run" | "apply";
  repairId: string | null;
  manifest: string;
  batchSize: number;
  hasCacheWrite1hCol: boolean;
  byOp: Record<OpKind, OpStats>;
  totals: OpStats;
  minTs: string | null;
  projectsRewound: boolean;
}

const emptyStats = (): OpStats => ({ ops: 0, matched: 0, unmatched: 0, usdBefore: 0, usdAfter: 0, usdDelta: 0 });

const requireString = (obj: Record<string, unknown>, field: string, line: number, allowEmpty = false): string => {
  const val = obj[field];
  if (typeof val !== "string" || (!allowEmpty && val.trim() === "")) {
    throw new Error(`line ${line}: expected non-empty string for "${field}"`);
  }
  return val;
};

const requireFiniteNumber = (obj: Record<string, unknown>, field: string, line: number): number => {
  const val = obj[field];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`line ${line}: expected finite number for "${field}"`);
  }
  return val;
};

const requireNonNegInt = (obj: Record<string, unknown>, field: string, line: number): number => {
  const val = requireFiniteNumber(obj, field, line);
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new Error(`line ${line}: expected non-negative integer for "${field}"`);
  }
  return val;
};

const requireIsoTimestamp = (obj: Record<string, unknown>, field: string, line: number): string => {
  const val = requireString(obj, field, line);
  if (Number.isNaN(Date.parse(val))) {
    throw new Error(`line ${line}: invalid ISO timestamp for "${field}": ${val}`);
  }
  return val;
};

/** Converts Unix epoch microseconds to an exact ISO-8601 microsecond UTC timestamp string without float precision loss. */
export function tsUsToIso(tsUs: number): string {
  if (!Number.isSafeInteger(tsUs) || tsUs < 0) {
    throw new Error(`invalid microsecond timestamp: ${tsUs}`);
  }
  const wholeSec = Math.floor(tsUs / 1_000_000);
  const remUs = tsUs - wholeSec * 1_000_000;
  const ms = Math.floor(remUs / 1000);
  const us = remUs - ms * 1000;
  const isoMs = new Date(wholeSec * 1000 + ms).toISOString();
  return `${isoMs.slice(0, -1)}${String(us).padStart(3, "0")}Z`;
}

/** Parses and validates one NDJSON line from a reconciliation manifest. */
export function parseManifestLine(line: string, lineNumber: number): ReconcileOp {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new Error(`line ${lineNumber}: invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`line ${lineNumber}: expected JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  const op = obj.op;
  if (op === "deactivate") {
    return {
      op,
      ts: requireIsoTimestamp(obj, "ts", lineNumber),
      historicalKey: requireString(obj, "historicalKey", lineNumber),
      reason: requireString(obj, "reason", lineNumber, true),
    };
  }
  if (op === "reprice") {
    const out: RepriceOp = {
      op,
      ts: requireIsoTimestamp(obj, "ts", lineNumber),
      historicalKey: requireString(obj, "historicalKey", lineNumber),
      estCostUsd: requireFiniteNumber(obj, "estCostUsd", lineNumber),
    };
    if (obj.cacheWrite1hTokens !== undefined) {
      out.cacheWrite1hTokens = requireNonNegInt(obj, "cacheWrite1hTokens", lineNumber);
    }
    return out;
  }
  if (op === "attribute_historical") {
    return {
      op,
      ts: requireIsoTimestamp(obj, "ts", lineNumber),
      historicalKey: requireString(obj, "historicalKey", lineNumber),
      project: requireString(obj, "project", lineNumber),
    };
  }
  if (op === "attribute_gateway") {
    const out: AttributeGatewayOp = {
      op,
      tsUs: requireNonNegInt(obj, "tsUs", lineNumber),
      provider: requireString(obj, "provider", lineNumber),
      identity: requireString(obj, "identity", lineNumber),
      app: requireString(obj, "app", lineNumber),
      model: requireString(obj, "model", lineNumber, true),
      inputTokens: requireNonNegInt(obj, "inputTokens", lineNumber),
      outputTokens: requireNonNegInt(obj, "outputTokens", lineNumber),
      cacheReadTokens: requireNonNegInt(obj, "cacheReadTokens", lineNumber),
      cacheWriteTokens: requireNonNegInt(obj, "cacheWriteTokens", lineNumber),
      project: requireString(obj, "project", lineNumber),
    };
    if (obj.estCostUsd !== undefined) {
      out.estCostUsd = requireFiniteNumber(obj, "estCostUsd", lineNumber);
    }
    return out;
  }
  throw new Error(`line ${lineNumber}: unsupported op "${String(op)}"`);
}

/** Parses plain or gzipped NDJSON bytes into validated reconciliation operations. */
export function parseManifestBuffer(buf: Uint8Array, filename = ""): ReconcileOp[] {
  const isGzip = (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) || filename.endsWith(".gz");
  const text = isGzip ? gunzipSync(buf).toString("utf8") : Buffer.from(buf).toString("utf8");
  const ops: ReconcileOp[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "") continue;
    ops.push(parseManifestLine(trimmed, i + 1));
  }
  return ops;
}

/** Splits an array into fixed-size batches. */
export function chunkOps<T>(ops: readonly T[], batchSize: number): T[][] {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
  }
  const batches: T[][] = [];
  for (let i = 0; i < ops.length; i += batchSize) {
    batches.push(ops.slice(i, i + batchSize));
  }
  return batches;
}

function gatewayTupleKey(op: AttributeGatewayOp): string {
  return JSON.stringify([
    op.tsUs,
    op.provider,
    op.identity,
    op.app,
    op.model,
    op.inputTokens,
    op.outputTokens,
    op.cacheReadTokens,
    op.cacheWriteTokens,
  ]);
}

/**
 * Batches `attribute_gateway` operations without splitting identical microsecond tuples across batch
 * boundaries, so per-tuple `ROW_NUMBER()` 1-to-1 matching stays exact within each transaction.
 */
export function chunkGatewayOps(ops: readonly AttributeGatewayOp[], batchSize: number): AttributeGatewayOp[][] {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new Error(`batchSize must be a positive integer, got ${batchSize}`);
  }
  const grouped = new Map<string, AttributeGatewayOp[]>();
  for (const op of ops) {
    const key = gatewayTupleKey(op);
    const list = grouped.get(key);
    if (list) list.push(op);
    else grouped.set(key, [op]);
  }
  const batches: AttributeGatewayOp[][] = [];
  let current: AttributeGatewayOp[] = [];
  for (const group of grouped.values()) {
    if (current.length > 0 && current.length + group.length > batchSize) {
      batches.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export function buildDeactivateSql(apply: boolean): string {
  const opsCte = `WITH ops AS (
    SELECT DISTINCT ON (x.ts::timestamptz, x.historical_key)
      x.ts::timestamptz AS ts,
      x.historical_key
    FROM jsonb_to_recordset($1::text::jsonb) AS x(ts text, historical_key text)
    ORDER BY x.ts::timestamptz, x.historical_key
  )`;
  if (!apply) {
    return `${opsCte},
  matched AS (
    SELECT g.ts, COALESCE(g.est_cost_usd, 0)::double precision AS old_cost
    FROM ops o
    JOIN gateway_usage g
      ON g.ts = o.ts AND g.historical_key = o.historical_key AND g.historical_active = true
  )
  SELECT
    COUNT(*)::int AS matched_rows,
    COALESCE(SUM(old_cost), 0)::double precision AS usd_before,
    0::double precision AS usd_after,
    MIN(ts)::text AS min_ts
  FROM matched`;
  }
  return `${opsCte},
  updated AS (
    UPDATE gateway_usage g
    SET historical_active = false
    FROM ops o
    WHERE g.ts = o.ts AND g.historical_key = o.historical_key AND g.historical_active = true
    RETURNING g.ts, COALESCE(g.est_cost_usd, 0)::double precision AS old_cost
  )
  SELECT
    COUNT(*)::int AS matched_rows,
    COALESCE(SUM(old_cost), 0)::double precision AS usd_before,
    0::double precision AS usd_after,
    MIN(ts)::text AS min_ts
  FROM updated`;
}

export function buildRepriceSql(apply: boolean, hasCacheWrite1hCol: boolean): string {
  const changePred = hasCacheWrite1hCol
    ? `(g.est_cost_usd IS DISTINCT FROM o.est_cost_usd OR (o.cache_write_1h_tokens IS NOT NULL AND g.cache_write_1h_tokens IS DISTINCT FROM o.cache_write_1h_tokens))`
    : `g.est_cost_usd IS DISTINCT FROM o.est_cost_usd`;
  const opsCte = `WITH ops AS (
    SELECT DISTINCT ON (x.ts::timestamptz, x.historical_key)
      x.ts::timestamptz AS ts,
      x.historical_key,
      x.est_cost_usd,
      x.cache_write_1h_tokens
    FROM jsonb_to_recordset($1::text::jsonb) AS x(ts text, historical_key text, est_cost_usd double precision, cache_write_1h_tokens bigint)
    ORDER BY x.ts::timestamptz, x.historical_key
  ),
  before_rows AS (
    SELECT
      g.ts,
      g.historical_key,
      COALESCE(g.est_cost_usd, 0)::double precision AS old_cost,
      o.est_cost_usd::double precision AS new_cost,
      o.cache_write_1h_tokens
    FROM ops o
    JOIN gateway_usage g
      ON g.ts = o.ts AND g.historical_key = o.historical_key AND g.historical_active = true
    WHERE ${changePred}
  )`;
  if (!apply) {
    return `${opsCte}
  SELECT
    COUNT(*)::int AS matched_rows,
    COALESCE(SUM(old_cost), 0)::double precision AS usd_before,
    COALESCE(SUM(new_cost), 0)::double precision AS usd_after,
    MIN(ts)::text AS min_ts
  FROM before_rows`;
  }
  const setClause = hasCacheWrite1hCol
    ? `est_cost_usd = b.new_cost, cache_write_1h_tokens = COALESCE(b.cache_write_1h_tokens, g.cache_write_1h_tokens)`
    : `est_cost_usd = b.new_cost`;
  return `${opsCte},
  updated AS (
    UPDATE gateway_usage g
    SET ${setClause}
    FROM before_rows b
    WHERE g.ts = b.ts AND g.historical_key = b.historical_key AND g.historical_active = true
    RETURNING g.ts, b.old_cost, COALESCE(g.est_cost_usd, 0)::double precision AS new_cost
  )
  SELECT
    COUNT(*)::int AS matched_rows,
    COALESCE(SUM(old_cost), 0)::double precision AS usd_before,
    COALESCE(SUM(new_cost), 0)::double precision AS usd_after,
    MIN(ts)::text AS min_ts
  FROM updated`;
}

export function buildAttributeHistoricalSql(apply: boolean): string {
  const opsCte = `WITH ops AS (
    SELECT DISTINCT ON (x.ts::timestamptz, x.historical_key)
      x.ts::timestamptz AS ts,
      x.historical_key,
      x.project
    FROM jsonb_to_recordset($1::text::jsonb) AS x(ts text, historical_key text, project text)
    ORDER BY x.ts::timestamptz, x.historical_key
  )`;
  if (!apply) {
    return `${opsCte},
  matched AS (
    SELECT g.ts, COALESCE(g.est_cost_usd, 0)::double precision AS cost
    FROM ops o
    JOIN gateway_usage g
      ON g.ts = o.ts AND g.historical_key = o.historical_key
    WHERE g.project IS DISTINCT FROM o.project
  )
  SELECT
    COUNT(*)::int AS matched_rows,
    COALESCE(SUM(cost), 0)::double precision AS usd_before,
    COALESCE(SUM(cost), 0)::double precision AS usd_after,
    MIN(ts)::text AS min_ts
  FROM matched`;
  }
  return `${opsCte},
  updated AS (
    UPDATE gateway_usage g
    SET project = o.project
    FROM ops o
    WHERE g.ts = o.ts AND g.historical_key = o.historical_key
      AND g.project IS DISTINCT FROM o.project
    RETURNING g.ts, COALESCE(g.est_cost_usd, 0)::double precision AS cost
  )
  SELECT
    COUNT(*)::int AS matched_rows,
    COALESCE(SUM(cost), 0)::double precision AS usd_before,
    COALESCE(SUM(cost), 0)::double precision AS usd_after,
    MIN(ts)::text AS min_ts
  FROM updated`;
}

export function buildAttributeGatewaySql(apply: boolean): string {
  const commonCtes = `WITH raw_ops AS (
    SELECT
      x.ord,
      x.ts::timestamptz AS ts,
      x.provider,
      x.identity,
      x.app,
      x.model,
      x.input_tokens,
      x.output_tokens,
      x.cache_read_tokens,
      x.cache_write_tokens,
      x.project,
      x.est_cost_usd
    FROM jsonb_to_recordset($1::text::jsonb) AS x(
      ord integer,
      ts text,
      provider text,
      identity text,
      app text,
      model text,
      input_tokens bigint,
      output_tokens bigint,
      cache_read_tokens bigint,
      cache_write_tokens bigint,
      project text,
      est_cost_usd double precision
    )
  ),
  numbered_ops AS (
    SELECT
      *,
      ROW_NUMBER() OVER (
        PARTITION BY ts, provider, identity, app, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
        ORDER BY ord
      ) AS rn
    FROM raw_ops
  ),
  distinct_keys AS (
    SELECT DISTINCT ts, provider, identity, app, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
    FROM raw_ops
  ),
  candidates AS (
    SELECT
      g.tableoid AS row_tableoid,
      g.ctid AS row_ctid,
      g.ts,
      g.provider,
      g.identity,
      g.app,
      COALESCE(g.model, '') AS model,
      g.input_tokens,
      g.output_tokens,
      g.cache_read_tokens,
      g.cache_write_tokens,
      g.project AS old_project,
      COALESCE(g.est_cost_usd, 0)::double precision AS old_cost,
      g.est_cost_usd AS raw_old_cost,
      ROW_NUMBER() OVER (
        PARTITION BY g.ts, g.provider, g.identity, g.app, COALESCE(g.model, ''), g.input_tokens, g.output_tokens, g.cache_read_tokens, g.cache_write_tokens
        ORDER BY g.tableoid, g.ctid
      ) AS rn
    FROM gateway_usage g
    JOIN distinct_keys k
      ON g.ts = k.ts
      AND g.provider = k.provider
      AND g.identity = k.identity
      AND g.app = k.app
      AND COALESCE(g.model, '') = k.model
      AND g.input_tokens = k.input_tokens
      AND g.output_tokens = k.output_tokens
      AND g.cache_read_tokens = k.cache_read_tokens
      AND g.cache_write_tokens = k.cache_write_tokens
    WHERE g.app <> 'historical-ingest'
  ),
  matched AS (
    SELECT
      c.row_tableoid,
      c.row_ctid,
      c.ts,
      c.old_cost,
      COALESCE(o.est_cost_usd, c.old_cost)::double precision AS new_cost,
      o.project AS new_project,
      o.est_cost_usd AS new_est_cost_usd
    FROM numbered_ops o
    JOIN candidates c
      ON c.ts = o.ts
      AND c.provider = o.provider
      AND c.identity = o.identity
      AND c.app = o.app
      AND c.model = o.model
      AND c.input_tokens = o.input_tokens
      AND c.output_tokens = o.output_tokens
      AND c.cache_read_tokens = o.cache_read_tokens
      AND c.cache_write_tokens = o.cache_write_tokens
      AND c.rn = o.rn
    WHERE c.old_project IS DISTINCT FROM o.project
       OR (o.est_cost_usd IS NOT NULL AND c.raw_old_cost IS DISTINCT FROM o.est_cost_usd)
  )`;
  if (!apply) {
    return `${commonCtes}
  SELECT
    COUNT(*)::int AS matched_rows,
    COALESCE(SUM(old_cost), 0)::double precision AS usd_before,
    COALESCE(SUM(new_cost), 0)::double precision AS usd_after,
    MIN(ts)::text AS min_ts
  FROM matched`;
  }
  return `${commonCtes},
  updated AS (
    UPDATE gateway_usage g
    SET project = m.new_project,
        est_cost_usd = COALESCE(m.new_est_cost_usd, g.est_cost_usd)
    FROM matched m
    WHERE g.ts = m.ts
      AND g.tableoid = m.row_tableoid
      AND g.ctid = m.row_ctid
    RETURNING g.ts, m.old_cost, COALESCE(g.est_cost_usd, 0)::double precision AS new_cost
  )
  SELECT
    COUNT(*)::int AS matched_rows,
    COALESCE(SUM(old_cost), 0)::double precision AS usd_before,
    COALESCE(SUM(new_cost), 0)::double precision AS usd_after,
    MIN(ts)::text AS min_ts
  FROM updated`;
}

interface BatchQueryRow {
  matched_rows: number | string;
  usd_before: number | string;
  usd_after: number | string;
  min_ts: string | null;
}

const earlierTs = (a: string | null, b: string | null): string | null => {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(b) < Date.parse(a) ? b : a;
};

export interface RunReconcileOptions {
  apply: boolean;
  batchSize: number;
  manifestLabel: string;
}

export async function runReconcile(sql: SQL, ops: readonly ReconcileOp[], opts: RunReconcileOptions): Promise<ReconcileSummary> {
  const { apply, batchSize, manifestLabel } = opts;
  const colRows = (await sql`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'gateway_usage'
        AND column_name = 'cache_write_1h_tokens'
    ) AS has_col`) as Array<{ has_col: boolean }>;
  const hasCacheWrite1hCol = colRows[0]?.has_col === true;

  const deactivateOps: DeactivateOp[] = [];
  const repriceOps: RepriceOp[] = [];
  const attrHistOps: AttributeHistoricalOp[] = [];
  const attrGwOps: AttributeGatewayOp[] = [];
  for (const op of ops) {
    if (op.op === "deactivate") deactivateOps.push(op);
    else if (op.op === "reprice") repriceOps.push(op);
    else if (op.op === "attribute_historical") attrHistOps.push(op);
    else attrGwOps.push(op);
  }

  let repairId: string | null = null;
  if (apply) {
    const inputs = {
      script: "reconcile-usage-v3",
      manifest: basename(manifestLabel),
      totalOps: ops.length,
      batchSize,
      countsByOp: {
        deactivate: deactivateOps.length,
        reprice: repriceOps.length,
        attribute_historical: attrHistOps.length,
        attribute_gateway: attrGwOps.length,
      },
    };
    const rows = (await sql`
      INSERT INTO gateway_usage_history_repairs (reconcile_version, inputs)
      VALUES (${RECONCILE_V3_VERSION}, ${JSON.stringify(inputs)}::text::jsonb)
      RETURNING id::text AS id`) as Array<{ id: string }>;
    repairId = String(rows[0]!.id);
  }

  const byOp: Record<OpKind, OpStats> = {
    deactivate: emptyStats(),
    reprice: emptyStats(),
    attribute_historical: emptyStats(),
    attribute_gateway: emptyStats(),
  };
  let minTs: string | null = null;

  const executeBatch = async (kind: OpKind, query: string, payload: unknown[], count: number) => {
    if (count === 0) return;
    const runQuery = async (conn: SQL): Promise<BatchQueryRow> => {
      const rows = (await conn.unsafe(query, [JSON.stringify(payload)])) as BatchQueryRow[];
      return rows[0] ?? { matched_rows: 0, usd_before: 0, usd_after: 0, min_ts: null };
    };
    const res = apply
      ? await sql.begin(async (tx) => {
        await authoriseHistoricalWriter(tx);
        await tx`SELECT set_config('ais.history_repair_id', ${repairId!}, true)`;
        return await runQuery(tx);
      })
      : await runQuery(sql);

    const matched = Number(res.matched_rows ?? 0);
    const usdBefore = Number(res.usd_before ?? 0);
    const usdAfter = Number(res.usd_after ?? 0);
    const stats = byOp[kind];
    stats.ops += count;
    stats.matched += matched;
    stats.unmatched += Math.max(0, count - matched);
    stats.usdBefore += usdBefore;
    stats.usdAfter += usdAfter;
    stats.usdDelta = stats.usdAfter - stats.usdBefore;
    minTs = earlierTs(minTs, res.min_ts);
  };

  // Run deactivate before reprice/attribute_historical so deactivated rows are never touched again.
  const deactivateSql = buildDeactivateSql(apply);
  for (const batch of chunkOps(deactivateOps, batchSize)) {
    const payload = batch.map((op) => ({ ts: op.ts, historical_key: op.historicalKey }));
    await executeBatch("deactivate", deactivateSql, payload, batch.length);
  }

  const repriceSql = buildRepriceSql(apply, hasCacheWrite1hCol);
  for (const batch of chunkOps(repriceOps, batchSize)) {
    const payload = batch.map((op) => ({
      ts: op.ts,
      historical_key: op.historicalKey,
      est_cost_usd: op.estCostUsd,
      cache_write_1h_tokens: op.cacheWrite1hTokens ?? null,
    }));
    await executeBatch("reprice", repriceSql, payload, batch.length);
  }

  const attrHistSql = buildAttributeHistoricalSql(apply);
  for (const batch of chunkOps(attrHistOps, batchSize)) {
    const payload = batch.map((op) => ({ ts: op.ts, historical_key: op.historicalKey, project: op.project }));
    await executeBatch("attribute_historical", attrHistSql, payload, batch.length);
  }

  const attrGwSql = buildAttributeGatewaySql(apply);
  for (const batch of chunkGatewayOps(attrGwOps, batchSize)) {
    const payload = batch.map((op, idx) => ({
      ord: idx + 1,
      ts: tsUsToIso(op.tsUs),
      provider: op.provider,
      identity: op.identity,
      app: op.app,
      model: op.model,
      input_tokens: op.inputTokens,
      output_tokens: op.outputTokens,
      cache_read_tokens: op.cacheReadTokens,
      cache_write_tokens: op.cacheWriteTokens,
      project: op.project,
      est_cost_usd: op.estCostUsd ?? null,
    }));
    await executeBatch("attribute_gateway", attrGwSql, payload, batch.length);
  }

  let projectsRewound = false;
  if (apply && minTs !== null) {
    await sql.begin(async (tx) => {
      await rewindProjectsState(tx, minTs!);
    });
    projectsRewound = true;
  }

  const totals = emptyStats();
  for (const kind of ["deactivate", "reprice", "attribute_historical", "attribute_gateway"] as const) {
    const s = byOp[kind];
    totals.ops += s.ops;
    totals.matched += s.matched;
    totals.unmatched += s.unmatched;
    totals.usdBefore += s.usdBefore;
    totals.usdAfter += s.usdAfter;
  }
  totals.usdDelta = totals.usdAfter - totals.usdBefore;

  return {
    mode: apply ? "apply" : "dry-run",
    repairId,
    manifest: manifestLabel,
    batchSize,
    hasCacheWrite1hCol,
    byOp,
    totals,
    minTs,
    projectsRewound,
  };
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let manifest = "";
  let apply = false;
  let batchSize = DEFAULT_BATCH_SIZE;
  let databaseUrl: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--apply") {
      apply = true;
    } else if (arg === "--dry-run") {
      apply = false;
    } else if (arg === "--manifest" || arg.startsWith("--manifest=")) {
      manifest = arg.startsWith("--manifest=") ? arg.slice("--manifest=".length) : (argv[++i] ?? "");
    } else if (arg === "--batch-size" || arg.startsWith("--batch-size=")) {
      const raw = arg.startsWith("--batch-size=") ? arg.slice("--batch-size=".length) : (argv[++i] ?? "");
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`--batch-size must be a positive integer, got "${raw}"`);
      }
      batchSize = parsed;
    } else if (arg === "--database-url" || arg.startsWith("--database-url=")) {
      databaseUrl = arg.startsWith("--database-url=") ? arg.slice("--database-url=".length) : (argv[++i] ?? "");
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun scripts/reconcile-usage-v3.ts --manifest <path.ndjson[.gz]> [--apply | --dry-run] [--batch-size 5000] [--database-url <url>]",
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!manifest.trim()) {
    throw new Error("--manifest <path> is required");
  }
  return { manifest, apply, batchSize, databaseUrl };
}

if (import.meta.main) {
  const cli = parseCliArgs(process.argv.slice(2));
  const dbUrl = cli.databaseUrl ?? process.env.AIS_GATEWAY_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error("error: set AIS_GATEWAY_DATABASE_URL, DATABASE_URL, or --database-url");
    process.exit(1);
  }
  const bytes = readFileSync(cli.manifest);
  const ops = parseManifestBuffer(bytes, cli.manifest);
  const sql = new SQL(dbUrl);
  try {
    const summary = await runReconcile(sql, ops, {
      apply: cli.apply,
      batchSize: cli.batchSize,
      manifestLabel: cli.manifest,
    });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await sql.close();
  }
}
