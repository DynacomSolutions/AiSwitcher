-- Reconcile full pre-gateway history across all canonical providers (claude, codex, kimi, etc.),
-- retire double-counted post-cutoff pool transcript rows (swap, pool, *-pool),
-- and rewind the project rollup so non-ok token-bearing rows and full all-time history are rolled up.

-- 1. Retain but retire pool-identity historical transcript rows on or after each provider's live gateway start
--    and reset their file state so they are re-ingested with the provider-wide live cutoff.
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS historical_active boolean NOT NULL DEFAULT true;

WITH provider_live AS (
  SELECT provider, min(ts) AS first_ts
  FROM gateway_usage
  WHERE app <> 'historical-ingest'
  GROUP BY provider
)
UPDATE gateway_usage g SET historical_active = false
FROM provider_live p
WHERE g.app = 'historical-ingest'
  AND g.historical_key LIKE 'tr:%'
  AND g.provider = p.provider
  AND (lower(g.identity) IN ('swap', 'pool') OR lower(g.identity) LIKE '%-pool')
  AND g.ts >= p.first_ts;

DELETE FROM gateway_usage_historical_file_state s
USING ais_transcript_file f
WHERE s.file_id = f.id
  AND (lower(f.identity) IN ('swap', 'pool') OR lower(f.identity) LIKE '%-pool');

-- 2. Reset history reconciliation state so the next historical-ingest tick reconciles
--    ALL providers from gateway_usage_history with exact transcript residual subtraction
--    and pre-coverage time-share scaling.
DELETE FROM gateway_usage_historical_history_state;

-- 3. Rewind gateway_usage_projects_state to the earliest ledger row so non-ok token-bearing
--    rows (e.g. Codex stream_error) and newly reconciled history are rolled up.
--    Existing gateway_usage_projects_daily rows stay readable until replaced chunk by chunk.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
