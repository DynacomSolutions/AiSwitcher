-- Re-reconcile host history with host-snapshot-daily-tokens distribution (reconcile_version = 3)
-- and rewind the projects rollup so previously misattributed hh:models:* rows re-roll up cleanly.
UPDATE gateway_usage_historical_history_state
SET reconcile_version = LEAST(reconcile_version, 2)
WHERE reconcile_version >= 3;

UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
