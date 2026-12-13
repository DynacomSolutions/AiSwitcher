import type { SQL } from "bun";
import { HISTORICAL_INGEST_APP, canonicalGatewayProvider, isSharedTranscriptIdentity, type HistoricalUsageEvent } from "./historical-ingest.ts";
import type { GatewayProvider, UsageHistoryStored } from "./types.ts";

export const HISTORICAL_INGEST_LOCK_KEY = 7_410_160;
// Bump when publication semantics change so the latest stored inputs are rechecked.
export const HISTORICAL_HISTORY_RECONCILE_VERSION = 15;
// Writer protocol checked by migration 0076 (ais.history_writer = '14'). It is not the projection revision.
export const HISTORICAL_WRITER_PROTOCOL = "14";

export async function authoriseHistoricalWriter(tx: SQL): Promise<void> {
  await tx`SELECT set_config('ais.history_writer', ${HISTORICAL_WRITER_PROTOCOL}, true)`;
}

// Fence a repeatable-read snapshot taken just before another publisher released the advisory lock.
export async function fenceHistoricalPublication(tx: SQL): Promise<void> {
  await tx`UPDATE gateway_usage_history_repair_control SET paused = paused WHERE id = 1`;
}

export async function rewindProjectsState(tx: SQL, minTs: string): Promise<void> {
  // Touch the cursor even when the date stays the same. A rollup may already be reading that day.
  await tx`
    UPDATE gateway_usage_projects_state s
    SET rolled_through = LEAST(s.rolled_through, (${minTs}::timestamptz AT TIME ZONE s.zone)::date),
        complete = s.complete AND s.rolled_through <= (${minTs}::timestamptz AT TIME ZONE s.zone)::date`;
}

async function rewindHistoricalRepair(tx: SQL, minTs: string): Promise<void> {
  await rewindProjectsState(tx, minTs);
  await tx`SET LOCAL ais.project_recovery_protocol = '2'`;
  // These are derived statistics. Re-evaluate the affected days without losing attribution decisions.
  await tx`
    UPDATE gateway_usage_project_recovery_state
    SET done_through = (${minTs}::timestamptz AT TIME ZONE 'UTC')::date,
        resume_provider = NULL, resume_identity = NULL, resume_session = NULL
    WHERE id = 1 AND done_through >= (${minTs}::timestamptz AT TIME ZONE 'UTC')::date`;
}

type Projection = {
  ts: Date;
  stamp: string;
  historical_key: string;
  provider: string;
  identity: string;
  model: string | null;
  client: string | null;
  session_key: string | null;
  project: string | null;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  reasoning_tokens: string | null;
  est_cost_usd: number | null;
  historical_active: boolean;
  edited: boolean;
};

const accountKey = (provider: string, identity: string) => JSON.stringify([provider, identity]);
const eventKey = (ts: Date | string, key: string) => JSON.stringify([new Date(ts).toISOString(), key]);

function hasUsage(row: UsageHistoryStored): boolean {
  return row.inputTokens > 0 || row.outputTokens > 0 || row.cacheReadTokens > 0 || row.cacheWriteTokens > 0 || row.estCostUsd > 0;
}

type Coverage = {
  daily: Map<string, Set<string | null>>;
  modelSpans: Map<string | null, Array<{ first: string; last: string }>>;
};

function snapshotKey(key: string, provider: string, identity: string) {
  const prefix = key.startsWith("hh:daily:") ? "hh:daily:" : key.startsWith("hh:models:") ? "hh:models:" : "hh:";
  const account = `${prefix}${provider}:${identity}:`;
  if (!key.startsWith(account)) return null;
  // The key carries the local snapshot day. Legacy keys can end at the day.
  const parts = /^(\d{4}-\d{2}-\d{2})(:.*)?$/u.exec(key.slice(account.length));
  return parts ? { prefix, day: parts[1]!, suffix: parts[2] ?? "" } : null;
}

type CoverageRow = Pick<Projection, "historical_key" | "provider" | "identity" | "model" | "project">;

function coverageGap(source: Coverage | undefined, row: CoverageRow) {
  if (!source) return "account";
  const key = snapshotKey(row.historical_key, row.provider, row.identity);
  if (!key) return "key";
  const { prefix, day, suffix } = key;
  const model = prefix === "hh:" ? "" : `:${row.model ?? ""}`;
  const project = row.project ? `:p:${row.project}` : "";
  // A share keeps its `:unpriced` key after the cost backfill prices it (a recorded revision). The key names the share, not its cost.
  const unpricedShare = prefix === "hh:models:" && suffix === `${model}:unpriced${project}`;
  if (!unpricedShare && suffix !== `${model}${project}`) return "suffix";
  const daily = source.daily.get(day);
  if (prefix !== "hh:models:" && daily && (daily.has(null) || daily.has(row.model))) return null;
  if (source.modelSpans.get(row.model)?.some(({ first, last }) => day >= first && day <= last)) return null;
  return prefix === "hh:models:" ? "modelSpan" : daily ? "model" : "day";
}

async function compressedRanges(tx: SQL): Promise<Array<{ start: number; end: number }>> {
  const [catalogue] = await tx`SELECT to_regclass('timescaledb_information.chunks') IS NOT NULL AS present`;
  if (catalogue?.present !== true) return [];
  const rows = await tx`
    SELECT c.range_start, c.range_end FROM timescaledb_information.chunks c
    WHERE c.is_compressed AND format('%I.%I', c.hypertable_schema, c.hypertable_name)::regclass = to_regclass('gateway_usage')`;
  return rows.map((r: { range_start: Date; range_end: Date }) => ({
    start: new Date(r.range_start).getTime(), end: new Date(r.range_end).getTime(),
  }));
}

function editedAttribution(row: Projection): boolean {
  const suffix = row.historical_key.match(/:p:([^:]+)$/u)?.[1] ?? null;
  return row.edited || row.session_key !== null || (row.project || null) !== suffix;
}

function equalProjection(row: Projection, event: HistoricalUsageEvent): boolean {
  return row.historical_active && row.model === event.model && row.client === event.client &&
    row.project === event.project && row.session_key === event.sessionKey &&
    row.input_tokens === String(event.inputTokens) && row.output_tokens === String(event.outputTokens) &&
    row.cache_read_tokens === String(event.cacheReadTokens) && row.cache_write_tokens === String(event.cacheWriteTokens) &&
    row.est_cost_usd === event.estCostUsd;
}

interface RepairInput {
  source: string;
  generation: Date | string;
  watermark: string;
  bedrockRegistryFingerprint: string;
  zone: string;
}

interface Usage {
  input: bigint;
  output: bigint;
  cacheRead: bigint;
  cacheWrite: bigint;
  cost: number;
}

const noUsage = (): Usage => ({ input: 0n, output: 0n, cacheRead: 0n, cacheWrite: 0n, cost: 0 });
const addUsage = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input, output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, cost: a.cost + b.cost,
});
const lessUsage = (a: Usage, b: Usage): boolean =>
  a.input < b.input || a.output < b.output || a.cacheRead < b.cacheRead || a.cacheWrite < b.cacheWrite ||
  a.cost + 1e-6 < b.cost;

function expectedResidual(before: Usage, moved: Usage): Usage {
  const residual = (a: bigint, b: bigint) => a > b ? a - b : 0n;
  return {
    input: residual(before.input, moved.input), output: residual(before.output, moved.output),
    cacheRead: residual(before.cacheRead, moved.cacheRead), cacheWrite: residual(before.cacheWrite, moved.cacheWrite),
    cost: Math.max(0, before.cost - moved.cost),
  };
}

type UsageColumns = Pick<Projection, "provider" | "identity" | "input_tokens" | "output_tokens" |
  "cache_read_tokens" | "cache_write_tokens" | "est_cost_usd">;

function aggregateUsage<T extends UsageColumns>(rows: Iterable<T>, group: (row: T) => string): Map<string, Usage> {
  const sums = new Map<string, Usage>();
  for (const row of rows) {
    const key = group(row);
    sums.set(key, addUsage(sums.get(key) ?? noUsage(), {
      input: BigInt(row.input_tokens), output: BigInt(row.output_tokens),
      cacheRead: BigInt(row.cache_read_tokens), cacheWrite: BigInt(row.cache_write_tokens), cost: Number(row.est_cost_usd ?? 0),
    }));
  }
  return sums;
}

export async function startHistoricalRepair(tx: SQL, inputs: readonly RepairInput[], version: number): Promise<string> {
  const [revision] = await tx`
    INSERT INTO gateway_usage_history_repairs (reconcile_version, inputs)
    VALUES (${version}, ${JSON.stringify(inputs)}::text::jsonb) RETURNING id::text`;
  const id = revision!.id as string;
  await authoriseHistoricalWriter(tx);
  await tx`SELECT set_config('ais.history_repair_id', ${id}, true)`;
  return id;
}

export interface ArchiveRepair {
  id: string;
  accounts: ReadonlySet<string>;
}

export class ArchiveRepairDeferred extends Error {
  constructor(message: string, readonly allowBaselineReconcile = true) {
    super(message);
  }
}

function snapshotCoverage(source: readonly UsageHistoryStored[]): Map<string, Coverage> {
  const accounts = new Map<string, Coverage>();
  for (const row of source) {
    const provider = canonicalGatewayProvider(row.provider);
    if (!provider) continue;
    const key = accountKey(provider, row.identity);
    const group = accounts.get(key) ?? { daily: new Map(), modelSpans: new Map() };
    accounts.set(key, group);
    if (!hasUsage(row)) continue;
    if (row.source === "host-snapshot-daily" && row.day) {
      const models = group.daily.get(row.day) ?? new Set<string | null>();
      models.add(row.model);
      group.daily.set(row.day, models);
    } else if (row.source === "host-snapshot-models" && row.firstDay && row.lastDay) {
      const spans = group.modelSpans.get(row.model) ?? [];
      spans.push({ first: row.firstDay, last: row.lastDay });
      group.modelSpans.set(row.model, spans);
    }
  }
  return accounts;
}

/** Use the same model intervals as the publication guard. Never bridge gaps between stored spans. */
export function snapshotModelDayCheck(source: readonly UsageHistoryStored[]) {
  const accounts = snapshotCoverage(source);
  return (provider: GatewayProvider, identity: string, model: string | null, day: string) =>
    accounts.get(accountKey(provider, identity))?.modelSpans.get(model)?.some(span => day >= span.first && day <= span.last) ?? false;
}

/** Read only the active projection. A matching key proves source coverage, not balance or registry continuity. */
export async function inspectSnapshotCoverage(tx: SQL, source: readonly UsageHistoryStored[]) {
  const accounts = snapshotCoverage(source);
  const rows = (await tx`
    SELECT historical_key, provider, identity, model, project
    FROM gateway_usage
    WHERE historical_active AND app = ${HISTORICAL_INGEST_APP} AND historical_key LIKE 'hh:%'`) as CoverageRow[];
  const missing = new Set<string>();
  const gaps = new Map<string, { provider: string; reason: string; rows: number }>();
  let uncoveredRows = 0;
  for (const row of rows) {
    const key = accountKey(row.provider, row.identity);
    const account = accounts.get(key);
    const reason = coverageGap(account, row);
    if (!reason) continue;
    const group = JSON.stringify([row.provider, reason]);
    const gap = gaps.get(group) ?? { provider: row.provider, reason, rows: 0 };
    gap.rows++;
    gaps.set(group, gap);
    missing.add(key);
    uncoveredRows++;
  }
  return {
    activeRows: rows.length, uncoveredRows, uncoveredAccounts: missing.size, gaps: [...gaps.values()],
    snapshotZones: new Set(source.map(row => row.zone || "UTC")).size,
  };
}

export async function publishHistoricalRepair(
  tx: SQL,
  inputs: readonly RepairInput[],
  source: readonly UsageHistoryStored[],
  events: readonly HistoricalUsageEvent[],
  version: number,
  archive?: ArchiveRepair & { projectBeforeActivation: () => Promise<HistoricalUsageEvent[]> },
): Promise<{ inserted: number; minTs: string | null; blockedAccounts: number }> {
  const accounts = snapshotCoverage(source);
  if (accounts.size === 0 && !archive) return { inserted: 0, minTs: null, blockedAccounts: 0 };
  const ranges = await compressedRanges(tx);
  const inCompressedRange = (ts: Date | string) => {
    const ms = new Date(ts).getTime();
    return ranges.some(({ start, end }) => ms >= start && ms < end);
  };
  const existing = (await tx`
    SELECT g.ts, g.ts::text AS stamp, g.historical_key, g.provider, g.identity, g.model, g.client, g.session_key, g.project,
      g.input_tokens::text, g.output_tokens::text, g.cache_read_tokens::text, g.cache_write_tokens::text, g.reasoning_tokens::text, g.est_cost_usd,
      g.historical_active, EXISTS (
        SELECT 1 FROM gateway_usage_historical_audit a
        WHERE a.table_name = 'gateway_usage' AND a.repair_id IS NULL AND a.ts = g.ts AND a.historical_key = g.historical_key
      ) AS edited
    FROM gateway_usage g
    WHERE g.app = ${HISTORICAL_INGEST_APP} AND g.historical_key LIKE 'hh:%'`) as Projection[];
  const byEvent = new Map<string, Projection>();
  const blocked = new Set<string>();
  for (const row of existing) {
    const key = accountKey(row.provider, row.identity);
    const data = accounts.get(key);
    if (!data) {
      if (row.historical_active) blocked.add(key);
      continue;
    }
    if (editedAttribution(row) || inCompressedRange(row.ts) || (row.historical_active && coverageGap(data, row) !== null)) blocked.add(key);
    byEvent.set(eventKey(row.ts, row.historical_key), row);
  }

  for (const e of events) {
    if (inCompressedRange(e.ts)) blocked.add(accountKey(e.provider, e.identity));
  }
  const byAccount = (r: { provider: string; identity: string }) => accountKey(r.provider, r.identity);
  const active = existing.filter((r) => r.historical_active);
  // Only newly activated transcript rows can justify a decrease in a published host balance.
  const activated = archive ? (await tx`
    SELECT new_row->>'provider' AS provider, new_row->>'identity' AS identity,
      to_char(ts AT TIME ZONE ${inputs[0]!.zone}::text, 'YYYY-MM-DD') AS day,
      new_row->>'input_tokens' AS input_tokens, new_row->>'output_tokens' AS output_tokens,
      new_row->>'cache_read_tokens' AS cache_read_tokens, new_row->>'cache_write_tokens' AS cache_write_tokens,
      new_row->>'est_cost_usd' AS est_cost_usd
    FROM gateway_usage_historical_audit
    WHERE repair_id = ${archive.id}::bigint AND table_name = 'gateway_usage' AND historical_key LIKE 'tr:%'
      AND NOT COALESCE((old_row->>'historical_active')::boolean, false)
      AND (new_row->>'historical_active')::boolean`) as Array<UsageColumns & { day: string }> : [];
  const sharedRows = activated.filter((r) => isSharedTranscriptIdentity(r.identity) && !accounts.has(byAccount(r)));
  const sharedProviders = new Set(sharedRows.map((r) => r.provider));
  const beforeActivation = archive && sharedProviders.size > 0 ? await archive.projectBeforeActivation() : [];
  // A model envelope can spread one snapshot across many days. Daily-only accounts
  // keep each day's bound, so excess coverage on one day cannot hide a missing day.
  const modelAccounts = new Set([
    ...active.filter((r) => r.historical_key.startsWith("hh:models:")),
    ...[...events, ...beforeActivation].filter((e) => e.historicalKey.startsWith("hh:models:")),
  ].map(byAccount));
  const bucket = (r: { provider: string; identity: string; day: string }) =>
    JSON.stringify([r.provider, r.identity, modelAccounts.has(byAccount(r)) ? null : r.day]);
  const prior = active.map((r) => ({ ...r, day: snapshotKey(r.historical_key, r.provider, r.identity)?.day ?? "" }));
  const usageFromEvent = (e: HistoricalUsageEvent) => ({
    provider: e.provider, identity: e.identity, day: snapshotKey(e.historicalKey, e.provider, e.identity)?.day ?? "",
    input_tokens: String(e.inputTokens), output_tokens: String(e.outputTokens),
    cache_read_tokens: String(e.cacheReadTokens), cache_write_tokens: String(e.cacheWriteTokens), est_cost_usd: e.estCostUsd,
  });
  const proposed = events.map(usageFromEvent);
  const before = aggregateUsage(prior, bucket);
  const after = aggregateUsage(proposed, bucket);
  const own = aggregateUsage(activated, bucket);
  const baseline = aggregateUsage(beforeActivation.map(usageFromEvent), bucket);
  for (const [key, total] of before) {
    const [provider, identity] = JSON.parse(key) as [string, string];
    if (sharedProviders.has(provider)) {
      // Check each account before the debit so another account's surplus cannot cover a partial snapshot.
      if (lessUsage(baseline.get(key) ?? noUsage(), total)) {
        throw new ArchiveRepairDeferred("shared archive has incomplete host-history coverage", false);
      }
      continue;
    }
    const next = after.get(key) ?? noUsage();
    const moved = own.get(key);
    if (lessUsage(addUsage(next, moved ?? noUsage()), total)) blocked.add(accountKey(provider, identity));
    if (moved && lessUsage(expectedResidual(total, moved), next)) blocked.add(accountKey(provider, identity));
  }
  // A shared transcript can replace usage across accounts. Check the debit once per provider.
  const modelProviders = new Set(prior.filter((r) => modelAccounts.has(byAccount(r))).map((r) => r.provider));
  const poolBucket = (r: { provider: string; day: string }) =>
    JSON.stringify([r.provider, modelProviders.has(r.provider) ? null : r.day]);
  const inSharedProvider = (r: { provider: string }) => sharedProviders.has(r.provider);
  const beforePool = aggregateUsage(prior.filter(inSharedProvider), poolBucket);
  const afterPool = aggregateUsage(proposed.filter(inSharedProvider), poolBucket);
  const movedPool = aggregateUsage(activated.filter(inSharedProvider), poolBucket);
  for (const [key, total] of beforePool) {
    const [provider] = JSON.parse(key) as [string];
    const next = afterPool.get(key) ?? noUsage();
    const moved = movedPool.get(key);
    if (lessUsage(addUsage(next, moved ?? noUsage()), total) || (moved && lessUsage(expectedResidual(total, moved), next))) {
      for (const row of prior) if (row.provider === provider) blocked.add(byAccount(row));
      for (const row of proposed) if (row.provider === provider) blocked.add(byAccount(row));
    }
  }
  const emittedKeys = new Set(events.map((e) => eventKey(e.ts, e.historicalKey)));
  for (const row of active) {
    if (row.reasoning_tokens && BigInt(row.reasoning_tokens) !== 0n && !emittedKeys.has(eventKey(row.ts, row.historical_key))) {
      blocked.add(byAccount(row));
    }
  }
  if (archive && [...blocked].some((key) => archive.accounts.has(key))) {
    throw new ArchiveRepairDeferred("host-history coverage is blocked for an overlapping archive");
  }

  const next = new Map<string, HistoricalUsageEvent>();
  for (const e of events) {
    const key = accountKey(e.provider, e.identity);
    if (blocked.has(key)) continue;
    const id = eventKey(e.ts, e.historicalKey);
    if (next.has(id)) throw new Error("duplicate host-history projection key");
    next.set(id, e);
  }
  const retire = existing.filter((row) => {
    const key = accountKey(row.provider, row.identity);
    return row.historical_active && accounts.has(key) && !blocked.has(key) &&
      !next.has(eventKey(row.ts, row.historical_key));
  });
  const changed: HistoricalUsageEvent[] = [];
  for (const [id, event] of next) {
    const row = byEvent.get(id);
    if (!row || !equalProjection(row, event)) changed.push(event);
  }
  if (changed.length === 0 && retire.length === 0) return { inserted: 0, minTs: null, blockedAccounts: blocked.size };

  if (!archive) {
    await fenceHistoricalPublication(tx);
    await startHistoricalRepair(tx, inputs, version);
  }

  for (let i = 0; i < retire.length; i += 500) {
    const keys = retire.slice(i, i + 500).map((r) => ({ ts: r.stamp, historical_key: r.historical_key }));
    await tx`
      UPDATE gateway_usage g SET historical_active = false
      FROM jsonb_to_recordset(${JSON.stringify(keys)}::text::jsonb) AS k(ts timestamptz, historical_key text)
      WHERE g.ts = k.ts AND g.historical_key = k.historical_key`;
  }

  for (let i = 0; i < changed.length; i += 500) {
    const rows = changed.slice(i, i + 500).map((e) => ({
      ts: e.ts, app: HISTORICAL_INGEST_APP, provider: e.provider, identity: e.identity, model: e.model,
      input_tokens: e.inputTokens, output_tokens: e.outputTokens, cache_read_tokens: e.cacheReadTokens,
      cache_write_tokens: e.cacheWriteTokens, est_cost_usd: e.estCostUsd, status: "ok", http_status: 200,
      latency_ms: 0, streamed: false, session_key: e.sessionKey, client: e.client, project: e.project,
      route_kind: "model", historical_key: e.historicalKey, historical_active: true,
    }));
    const applied = await tx`
      INSERT INTO gateway_usage ${tx(rows)}
      ON CONFLICT (ts, historical_key) WHERE historical_key IS NOT NULL DO UPDATE SET
        model = EXCLUDED.model, client = EXCLUDED.client, project = EXCLUDED.project, session_key = EXCLUDED.session_key,
        input_tokens = EXCLUDED.input_tokens, output_tokens = EXCLUDED.output_tokens, cache_read_tokens = EXCLUDED.cache_read_tokens,
        cache_write_tokens = EXCLUDED.cache_write_tokens, est_cost_usd = EXCLUDED.est_cost_usd, historical_active = true
      WHERE gateway_usage.app = EXCLUDED.app AND gateway_usage.provider = EXCLUDED.provider AND gateway_usage.identity = EXCLUDED.identity
      RETURNING ts`;
    if (applied.length !== rows.length) throw new Error("host-history projection key belongs to a different ledger row");
  }

  const minTs = [...retire.map((r) => r.ts.toISOString()), ...changed.map((e) => e.ts)].sort()[0]!;
  await rewindHistoricalRepair(tx, minTs);
  return { inserted: changed.length, minTs, blockedAccounts: blocked.size };
}

/** Undo the latest applied repair and pause automatic publication. A later edit aborts the whole rollback. */
export async function rollbackHistoricalRepair(sql: SQL): Promise<{ revision: string; minTs: string } | null> {
  return sql.begin(async (tx) => {
    await tx`SET LOCAL TIME ZONE 'UTC'`;
    await tx`SET LOCAL statement_timeout = '20s'`;
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SELECT pg_advisory_xact_lock(${HISTORICAL_INGEST_LOCK_KEY})`;
    const [repair] = await tx`SELECT id::text, archive_checkpoints FROM gateway_usage_history_repairs WHERE reverted_at IS NULL ORDER BY id DESC LIMIT 1`;
    if (!repair) return null;
    const id = repair.id as string;
    await authoriseHistoricalWriter(tx);
    await tx`SELECT set_config('ais.history_repair_id', ${id}, true)`;
    const [result] = await tx`
      WITH changes AS MATERIALIZED (
        SELECT ts, historical_key, min(id) AS first_id,
          historical_key LIKE 'tr:%' AND bool_and(operation = 'UPDATE' AND old_row IS NOT NULL AND new_row IS NOT NULL
            AND old_row - 'est_cost_usd' = new_row - 'est_cost_usd'
            AND old_row->'est_cost_usd' IS DISTINCT FROM new_row->'est_cost_usd') AS price_only,
          (array_agg(old_row ORDER BY id))[1] AS old_row, (array_agg(new_row ORDER BY id DESC))[1] AS new_row
        FROM gateway_usage_historical_audit WHERE repair_id = ${id}::bigint AND table_name = 'gateway_usage'
        GROUP BY ts, historical_key
      ), restored AS (
        UPDATE gateway_usage g SET historical_active = COALESCE(p.historical_active, false),
          model = CASE WHEN c.old_row IS NULL THEN g.model ELSE p.model END,
          client = CASE WHEN c.old_row IS NULL THEN g.client ELSE p.client END,
          project = CASE WHEN c.price_only OR c.old_row IS NULL THEN g.project ELSE p.project END,
          session_key = CASE WHEN c.price_only OR c.old_row IS NULL THEN g.session_key ELSE p.session_key END,
          input_tokens = COALESCE(p.input_tokens, g.input_tokens), output_tokens = COALESCE(p.output_tokens, g.output_tokens),
          cache_read_tokens = COALESCE(p.cache_read_tokens, g.cache_read_tokens), cache_write_tokens = COALESCE(p.cache_write_tokens, g.cache_write_tokens),
          est_cost_usd = CASE WHEN c.old_row IS NULL THEN g.est_cost_usd ELSE p.est_cost_usd END
        FROM changes c CROSS JOIN LATERAL jsonb_populate_record(NULL::gateway_usage, c.old_row) p
        WHERE g.ts = c.ts AND g.historical_key = c.historical_key AND (to_jsonb(g) = c.new_row
            OR (c.price_only AND to_jsonb(g) - 'project' - 'session_key' = c.new_row - 'project' - 'session_key'))
          AND NOT EXISTS (
            SELECT 1 FROM gateway_usage_historical_audit a WHERE a.table_name = 'gateway_usage'
              AND a.ts = c.ts AND a.historical_key = c.historical_key AND a.repair_id IS NULL AND a.id > c.first_id
              AND NOT (c.price_only AND a.operation = 'UPDATE' AND a.old_row IS NOT NULL AND a.new_row IS NOT NULL
                AND a.old_row - 'project' - 'session_key' = a.new_row - 'project' - 'session_key')
          )
        RETURNING g.ts
      )
      SELECT (SELECT count(*) FROM changes)::int AS expected, count(*)::int AS restored, min(ts) AS min_ts FROM restored`;
    if (!result?.min_ts || result.expected !== result.restored) throw new Error("historical repair rollback conflicts with a later ledger edit");
    const minTs = new Date(result.min_ts).toISOString();
    if (repair.archive_checkpoints) {
      const { kind, ids } = repair.archive_checkpoints as { kind: "session" | "transcript"; ids: string[] };
      // Keep derived counts and mark the original files for replay. Archive objects and parts stay where they are.
      if (kind === "session") {
        await tx`UPDATE gateway_usage_historical_session_state SET generation = -1 WHERE file_id = ANY(${ids}::bigint[])`;
      } else {
        await tx`UPDATE gateway_usage_historical_file_state SET generation = -1 WHERE file_id = ANY(${ids}::bigint[])`;
      }
    }
    await tx`UPDATE gateway_usage_history_repairs SET reverted_at = now() WHERE id = ${id}::bigint`;
    await tx`UPDATE gateway_usage_history_repair_control SET paused = true WHERE id = 1`;
    await tx`UPDATE gateway_usage_historical_history_state SET reconcile_version = 0`;
    await rewindHistoricalRepair(tx, minTs);
    return { revision: id, minTs };
  });
}
