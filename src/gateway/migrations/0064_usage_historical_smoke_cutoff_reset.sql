-- Live cutoffs now ignore smoke/e2e apps and non-successful or empty requests, so files that
-- were skipped against an early smoke cutoff must be evaluated again. Bumping
-- HISTORICAL_HISTORY_RECONCILE_VERSION to 5 makes the host-history reconciler run again.
DELETE FROM gateway_usage_historical_file_state
WHERE status = 'skipped'
   OR error = 'post_cutoff';

UPDATE gateway_usage_historical_history_state
SET reconcile_version = LEAST(reconcile_version, 4)
WHERE reconcile_version >= 5;

UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
