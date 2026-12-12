-- Serialize with historical workers (HISTORICAL_INGEST_LOCK_KEY).
SELECT pg_advisory_xact_lock(7410160);

-- Recovery v4 could release ownership after an independent edit without invalidating spend.
-- It kept the version of the original write, which can be older than v4.
WITH affected AS (
  SELECT min(p.ts) AS min_ts
  FROM gateway_usage_project_recovery_rows p
  WHERE p.disposition = 'manual_override' AND p.version <= 4 AND p.provider = 'codex'
), rewound AS (
  UPDATE gateway_usage_projects_state s
  SET rolled_through = LEAST(s.rolled_through, (a.min_ts AT TIME ZONE s.zone)::date),
      complete = s.complete AND s.rolled_through <= (a.min_ts AT TIME ZONE s.zone)::date
  FROM affected a WHERE a.min_ts IS NOT NULL
)
UPDATE gateway_usage_historical_history_state
SET reconcile_version = 0
WHERE reconcile_version <> 0 AND EXISTS (SELECT 1 FROM affected WHERE min_ts IS NOT NULL);
