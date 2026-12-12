// SQL emitted by project recovery version 2 at the base of the spend recovery change.

export const legacyCleanup = `DELETE FROM gateway_usage_project_recovery_rows p WHERE p.ts >= $1::timestamptz AND p.ts < $2::timestamptz AND NOT EXISTS (
       SELECT 1 FROM gateway_usage g WHERE g.historical_key = p.historical_key AND g.ts = p.ts AND g.ts >= $1::timestamptz AND g.ts < $2::timestamptz AND g.project = p.label)`;

export const legacyApply = `WITH v AS (SELECT * FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::boolean[]) AS x(provider, identity, sid, label, archived)),
     t AS MATERIALIZED (
       SELECT g.ts, g.historical_key, g.provider, g.identity, v.sid, v.label, g.project AS old_project, COALESCE(btrim(g.session_key), '') = '' AS key_recovered
       FROM gateway_usage g
       JOIN v ON v.provider = g.provider AND v.identity = g.identity
       CROSS JOIN LATERAL (SELECT CASE WHEN g.provider IN ('claude', 'codex', 'kimi', 'gemini', 'subq') AND g.identity <> '' AND starts_with(g.historical_key, 'tr:' || g.provider || ':' || g.identity || ':')
        THEN NULLIF(split_part(substr(g.historical_key, length('tr:' || g.provider || ':' || g.identity || ':') + 1), ':', 1), '') END AS d) k
       WHERE g.app = 'historical-ingest' AND g.ts >= $1::timestamptz AND g.ts < $2::timestamptz AND g.historical_key LIKE 'tr:%' AND COALESCE(NULLIF(btrim(g.project), ''), '') = '' AND (g.status = 'ok' OR g.input_tokens > 0 OR g.output_tokens > 0 OR g.cache_read_tokens > 0 OR g.cache_write_tokens > 0 OR COALESCE(g.est_cost_usd, 0) > 0)
         AND k.d = v.sid
         AND (btrim(g.session_key) = v.sid OR (COALESCE(btrim(g.session_key), '') = '' AND v.archived))),
     u AS (
       UPDATE gateway_usage g SET project = t.label, session_key = t.sid FROM t
       WHERE g.historical_key = t.historical_key AND g.ts = t.ts AND g.ts >= $1::timestamptz AND g.ts < $2::timestamptz AND g.app = 'historical-ingest' AND COALESCE(NULLIF(btrim(g.project), ''), '') = ''
       RETURNING g.historical_key, g.ts),
     i AS (
       INSERT INTO gateway_usage_project_recovery_rows (historical_key, ts, provider, identity, session_key, label, previous_project, key_recovered, version, written_at)
       SELECT t.historical_key, t.ts, t.provider, t.identity, t.sid, t.label, t.old_project, t.key_recovered, $8::int, now()
       FROM t JOIN u ON u.historical_key = t.historical_key AND u.ts = t.ts
       ON CONFLICT (historical_key, ts) DO UPDATE SET provider = EXCLUDED.provider, identity = EXCLUDED.identity, session_key = EXCLUDED.session_key,
         label = EXCLUDED.label, previous_project = EXCLUDED.previous_project, key_recovered = EXCLUDED.key_recovered, version = EXCLUDED.version, written_at = EXCLUDED.written_at
       RETURNING ts)
     SELECT count(*)::int AS changed, min(ts) AS min_ts FROM i`;

export const legacyRevise = `WITH v AS (SELECT * FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) AS x(provider, identity, sid, label)),
     t AS MATERIALIZED (
       SELECT p.historical_key, p.ts, p.label AS old_label, p.previous_project, p.key_recovered, NULLIF(v.label, '') AS new_label
       FROM gateway_usage_project_recovery_rows p JOIN v ON v.provider = p.provider AND v.identity = p.identity AND v.sid = p.session_key
       JOIN gateway_usage g ON g.historical_key = p.historical_key AND g.ts = p.ts
       WHERE p.ts >= $1::timestamptz AND p.ts < $2::timestamptz AND g.ts >= $1::timestamptz AND g.ts < $2::timestamptz AND g.app = 'historical-ingest'
         AND g.project = p.label AND p.label IS DISTINCT FROM NULLIF(v.label, '')),
     u AS (
       UPDATE gateway_usage g SET project = CASE WHEN t.new_label IS NULL THEN t.previous_project ELSE t.new_label END,
              session_key = CASE WHEN t.new_label IS NULL AND t.key_recovered THEN NULL ELSE g.session_key END
       FROM t WHERE g.historical_key = t.historical_key AND g.ts = t.ts AND g.ts >= $1::timestamptz AND g.ts < $2::timestamptz AND g.app = 'historical-ingest' AND g.project = t.old_label
       RETURNING g.historical_key, g.ts),
     d AS (
       DELETE FROM gateway_usage_project_recovery_rows p USING t, u
       WHERE p.historical_key = t.historical_key AND p.ts = t.ts AND u.historical_key = t.historical_key AND u.ts = t.ts AND t.new_label IS NULL
       RETURNING 1),
     r AS (
       UPDATE gateway_usage_project_recovery_rows p SET label = t.new_label, version = $7::int, written_at = now() FROM t, u
       WHERE p.historical_key = t.historical_key AND p.ts = t.ts AND u.historical_key = t.historical_key AND u.ts = t.ts AND t.new_label IS NOT NULL
       RETURNING 1)
     SELECT (SELECT count(*) FROM u)::int AS changed, (SELECT min(ts) FROM u) AS min_ts`;

export const legacyRollback = `WITH t AS MATERIALIZED (
         SELECT p.historical_key, p.ts, p.label, p.previous_project, p.key_recovered FROM gateway_usage_project_recovery_rows p
         WHERE p.ts >= $1::timestamptz AND p.ts < $2::timestamptz ORDER BY p.ts, p.historical_key LIMIT $3::int),
       u AS (
         UPDATE gateway_usage g SET project = t.previous_project, session_key = CASE WHEN t.key_recovered THEN NULL ELSE g.session_key END
         FROM t WHERE g.historical_key = t.historical_key AND g.ts = t.ts AND g.ts >= $1::timestamptz AND g.ts < $2::timestamptz
           AND g.app = 'historical-ingest' AND g.project = t.label
         RETURNING g.historical_key, g.ts),
       d AS (DELETE FROM gateway_usage_project_recovery_rows p USING t WHERE p.historical_key = t.historical_key AND p.ts = t.ts RETURNING to_char(p.ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day)
       SELECT (SELECT count(*) FROM t)::int AS taken, (SELECT count(*) FROM u)::int AS changed, (SELECT min(ts) FROM u) AS min_ts,
              (SELECT array_agg(DISTINCT day) FROM d) AS days`;
