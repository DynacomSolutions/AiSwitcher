import type { SQL } from "bun";
import { estimateCostWarn, type UsageCounts } from "./usage.ts";
import { matchKimiStep, MAX_KIMI_STEP_MS, type KimiStep } from "./transcripts/kimi-usage.ts";

const START = Date.parse("2026-12-02T00:00:00+07:00");
const SUBQ_END = Date.parse("2026-12-06T00:00:00+07:00");
const END = Date.parse("2026-12-07T00:00:00+07:00");
const DAY = 86_400_000;
const SLICE = 900_000;
const ROW_LIMIT = 4_096;
const LEASE = 7_410_156;
const PROVIDERS = ["kimi", "subq"] as const;
type Provider = typeof PROVIDERS[number];

interface Row {
  candidate: boolean;
  ts: string;
  app: string;
  provider: Provider;
  session_key: string | null;
  client: string | null;
  model: string | null;
  status: string;
  route_kind: string | null;
  latency_ms: number;
  input_tokens: number | bigint;
  output_tokens: number | bigint;
  cache_read_tokens: number | bigint;
  cache_write_tokens: number | bigint;
  reasoning_tokens: number | bigint | null;
}

type Counters = Required<Pick<UsageCounts, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "reasoningTokens">>;
const zero = (): Counters => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
const fromRow = (r: Row): Counters => ({ inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), cacheReadTokens: Number(r.cache_read_tokens), cacheWriteTokens: Number(r.cache_write_tokens), reasoningTokens: Number(r.reasoning_tokens ?? 0) });
function add(target: Counters, counts: Counters): void {
  for (const key of Object.keys(target) as Array<keyof Counters>) target[key] += counts[key];
}

interface Summary { matched: number; unmatched: number; before: Counters; after: Counters }
type Totals = Record<Provider, Summary>;
const emptySummary = (): Summary => ({ matched: 0, unmatched: 0, before: zero(), after: zero() });
const empty = (): Totals => ({ kimi: emptySummary(), subq: emptySummary() });
interface State { cursor: number; totals: Totals }
interface Change { ts: string; app: string; provider: Provider; session_key: string; counts: UsageCounts; cost: number | null }

const iso = (ms: number): string => new Date(ms).toISOString();
const at = (row: Row): number => Date.parse(row.ts);
const request = (row: Row) => ({ end: at(row), latency: row.latency_ms });

export class UsageRestore {
  private preview: State = { cursor: START, totals: empty() };
  private reportedPartial = false;
  private readonly cache = new Map<string, { steps: KimiStep[] | undefined; expiresAt: number }>();

  constructor(
    private readonly sql: SQL,
    private readonly archive: { steps(session: string): Promise<KimiStep[] | undefined> },
    private readonly dryRun: boolean,
    private readonly log: (line: string) => void,
  ) {}

  private async steps(session: string): Promise<KimiStep[] | undefined> {
    const cached = this.cache.get(session);
    if (cached && cached.expiresAt > Date.now()) return cached.steps;
    // Cache only the counters and times. A transient object-store error leaves the cursor unchanged.
    const steps = await this.archive.steps(session);
    if (this.cache.size >= 32) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(session, { steps, expiresAt: Date.now() + 60_000 });
    return steps;
  }

  /** Process at most one short window. The caller runs this on the gateway leader, away from the request path. */
  async tick(now: Date, canWrite = () => true): Promise<boolean> {
    const state = this.dryRun ? this.preview : await this.readState();
    const { cursor } = state;
    if (cursor >= END) return false;
    const dayStart = START + Math.floor((cursor - START) / DAY) * DAY;
    let until = Math.min(cursor + SLICE, dayStart + DAY);
    // Leave time for the gateway buffer and the transcript shipper to commit their last records.
    if (until > now.getTime() - 900_000) {
      if (!this.reportedPartial && cursor > dayStart) {
        this.logDay(dayStart, state.totals, true);
        this.reportedPartial = true;
      }
      return true;
    }
    let rows = await this.rows(cursor, until);
    while (rows.length > ROW_LIMIT) {
      if (until - cursor <= 1_000) throw new Error("restore query exceeded its row limit");
      until = cursor + Math.floor((until - cursor) / 2);
      rows = await this.rows(cursor, until);
    }
    const totals = structuredClone(state.totals);
    const sessions = new Map<string, Row[]>();
    for (const row of rows) {
      if (row.provider !== "kimi" || !row.session_key) continue;
      const list = sessions.get(row.session_key) ?? [];
      list.push(row);
      sessions.set(row.session_key, list);
    }
    const changes: Change[] = [];
    for (const row of rows) {
      if (!canWrite()) return true;
      if (!row.candidate) continue;
      const before = fromRow(row);
      const summary = totals[row.provider];
      add(summary.before, before);
      const counts = await this.match(row, sessions);
      if (!counts || !row.session_key) {
        summary.unmatched += 1;
        add(summary.after, before);
        continue;
      }
      summary.matched += 1;
      add(summary.after, { ...counts, reasoningTokens: counts.reasoningTokens ?? 0 });
      const cost = this.dryRun ? null : estimateCostWarn(row.provider, { ...counts, ...(row.model ? { model: row.model } : {}) }, this.log) ?? null;
      changes.push({ ts: row.ts, app: row.app, provider: row.provider, session_key: row.session_key, counts, cost });
    }
    const dayEnds = (until - START) % DAY === 0;
    const next = { cursor: until, totals: dayEnds ? empty() : totals };
    if (this.dryRun) this.preview = next;
    else if (!canWrite() || !await this.write(cursor, next, changes)) return true;
    if (dayEnds) {
      this.logDay(dayStart, totals, false);
      this.reportedPartial = false;
    }
    return until < END;
  }

  private logDay(start: number, totals: Totals, partial: boolean): void {
    const day = iso(start + 25_200_000).slice(0, 10);
    for (const provider of PROVIDERS) {
      if (provider === "subq" && start >= SUBQ_END) continue;
      this.log(JSON.stringify({ event: "usage_restore_20261206", provider, day, dryRun: this.dryRun, partial, ...totals[provider] }));
    }
  }

  private async match(row: Row, sessions: Map<string, Row[]>): Promise<UsageCounts | undefined> {
    // SubQ's OpenCode session database is outside the transcript archive. File uploads and failed calls have no proved step.
    if (row.provider !== "kimi" || (row.client !== "openai" && row.client !== "kimi-code-cli") || row.status !== "ok" || row.route_kind !== "model" || !row.model || !row.session_key) return undefined;
    const peers = sessions.get(row.session_key)!;
    if (peers.filter((peer) => peer.ts === row.ts && peer.app === row.app).length !== 1) return undefined;
    const steps = await this.steps(row.session_key);
    if (!steps) return undefined;
    return matchKimiStep(request(row), steps, peers.filter((peer) => peer.route_kind === "model" || peer.route_kind === null).map(request));
  }

  private async readState(): Promise<State> {
    const [row] = await this.sql<{ cursor_at: Date; totals: Totals }[]>`SELECT cursor_at, totals FROM gateway_usage_restore_state_20261206`;
    return row ? { cursor: new Date(row.cursor_at).getTime(), totals: row.totals } : { cursor: START, totals: empty() };
  }

  private async rows(from: number, until: number): Promise<Row[]> {
    const margin = MAX_KIMI_STEP_MS + 1_000;
    return await this.sql.begin(async (tx) => {
      await tx`SET LOCAL statement_timeout = '2s'`;
      return tx<Row[]>`
        WITH batch AS MATERIALIZED (
          SELECT *, true AS candidate FROM gateway_usage
          WHERE ts >= ${iso(from)}::timestamptz AND ts < ${iso(until)}::timestamptz
            AND route_kind = 'model' AND input_tokens = 0
            AND (
              (provider = 'subq' AND ts < ${iso(SUBQ_END)}::timestamptz)
              OR (provider = 'kimi' AND output_tokens = 0 AND cache_read_tokens = 0 AND cache_write_tokens = 0 AND coalesce(reasoning_tokens, 0) = 0)
            )
          LIMIT ${ROW_LIMIT + 1}
        ), peers AS (
          SELECT g.*, false AS candidate FROM gateway_usage g
          WHERE g.ts >= ${iso(from - margin)}::timestamptz AND g.ts < ${iso(until + margin)}::timestamptz
            AND g.provider = 'kimi'
            AND (g.ts >= ${iso(from)}::timestamptz AND g.ts < ${iso(until)}::timestamptz AND g.route_kind = 'model'
                 AND g.input_tokens = 0 AND g.output_tokens = 0 AND g.cache_read_tokens = 0 AND g.cache_write_tokens = 0
                 AND coalesce(g.reasoning_tokens, 0) = 0) IS NOT TRUE
            AND g.session_key IN (SELECT session_key FROM batch WHERE provider = 'kimi')
          LIMIT ${ROW_LIMIT + 1}
        )
        SELECT candidate, ts::text, app, provider, session_key, client, model, status, route_kind, latency_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
        FROM (SELECT * FROM batch UNION ALL SELECT * FROM peers) AS rows
        LIMIT ${ROW_LIMIT + 1}`;
    });
  }

  private async write(expected: number, next: State, changes: Change[]): Promise<boolean> {
    return await this.sql.begin(async (tx) => {
      await tx`SET LOCAL statement_timeout = '2s'`;
      await tx`SET LOCAL lock_timeout = '250ms'`;
      const [lease] = await tx`SELECT pg_try_advisory_xact_lock(${LEASE}::bigint) AS got`;
      if (!lease?.got) return false;
      const [state] = await tx`SELECT cursor_at FROM gateway_usage_restore_state_20261206`;
      if ((state ? new Date(state.cursor_at).getTime() : START) !== expected) return false;
      if (changes.length > 0) {
        const values = changes.map(({ counts, ...change }) => ({ ...change, ...counts }));
        const changed = await tx`
          WITH plan AS (
            SELECT * FROM jsonb_to_recordset(${JSON.stringify(values)}::text::jsonb) AS p(
              ts timestamptz, app text, provider text, session_key text, cost double precision,
              "inputTokens" bigint, "outputTokens" bigint, "cacheReadTokens" bigint, "cacheWriteTokens" bigint, "reasoningTokens" bigint)
          ), backup AS (
            INSERT INTO gateway_usage_restore_backup_20261206
            SELECT g.ts, g.provider, g.app, g.session_key, g.input_tokens, g.output_tokens,
              g.cache_read_tokens, g.cache_write_tokens, g.reasoning_tokens, g.est_cost_usd
            FROM gateway_usage g JOIN plan p USING (ts, provider, app, session_key)
            WHERE g.ts >= ${iso(expected)}::timestamptz AND g.ts < ${iso(next.cursor)}::timestamptz
              AND g.route_kind = 'model'
              AND g.input_tokens = 0 AND g.output_tokens = 0 AND g.cache_read_tokens = 0 AND g.cache_write_tokens = 0
              AND coalesce(g.reasoning_tokens, 0) = 0
            RETURNING ts, provider, app, session_key
          )
          UPDATE gateway_usage g SET input_tokens = p."inputTokens", output_tokens = p."outputTokens",
            cache_read_tokens = p."cacheReadTokens", cache_write_tokens = p."cacheWriteTokens",
            reasoning_tokens = p."reasoningTokens", est_cost_usd = p.cost
          FROM plan p JOIN backup b USING (ts, provider, app, session_key)
          WHERE g.ts = p.ts AND g.provider = p.provider AND g.app = p.app AND g.session_key = p.session_key
            AND g.ts >= ${iso(expected)}::timestamptz AND g.ts < ${iso(next.cursor)}::timestamptz
            AND g.route_kind = 'model'
            AND g.input_tokens = 0 AND g.output_tokens = 0 AND g.cache_read_tokens = 0 AND g.cache_write_tokens = 0
            AND coalesce(g.reasoning_tokens, 0) = 0
          RETURNING 1`;
        if (changed.length !== changes.length) throw new Error("restore ledger rows changed during the match");
        const oldest = iso(Math.min(...changes.map((row) => Date.parse(row.ts))));
        await tx`UPDATE gateway_usage_projects_state SET rolled_through = LEAST(rolled_through, (${oldest}::timestamptz AT TIME ZONE zone)::date - 1), complete = false`;
        await tx`UPDATE gateway_usage_tools_state SET rolled_through = LEAST(rolled_through, (${oldest}::timestamptz AT TIME ZONE zone)::date - 1), complete = false`;
      }
      await tx`INSERT INTO gateway_usage_restore_state_20261206 (cursor_at, totals) VALUES (${iso(next.cursor)}::timestamptz, ${JSON.stringify(next.totals)}::text::jsonb)
        ON CONFLICT (singleton) DO UPDATE SET cursor_at = EXCLUDED.cursor_at, totals = EXCLUDED.totals`;
      return true;
    });
  }
}
