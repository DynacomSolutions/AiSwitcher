-- Live cutoffs now ignore smoke/e2e apps and non-successful or empty requests, so files that
-- were skipped against an early smoke cutoff must be evaluated again. Bumping
-- HISTORICAL_HISTORY_RECONCILE_VERSION to 5 makes the host-history reconciler run again.
DELETE FROM gateway_usage_historical_file_state
WHERE status = 'skipped'
   OR error = 'post_cutoff'
   OR (
     status = 'done'
     AND EXISTS (
       SELECT 1 FROM ais_transcript_file f
       WHERE f.id = gateway_usage_historical_file_state.file_id
         AND COALESCE(f.last_event_at, f.first_event_at) >=
             (SELECT min(ts) FROM gateway_usage WHERE app <> 'historical-ingest')
     )
   );
-- The last clause re-reads done files that straddle the old cutoff. ON CONFLICT DO NOTHING on historical_key
-- prevents duplicate rows.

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
