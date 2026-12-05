-- Rewind EVERY gateway_usage_projects_state row (complete or not) so the leader re-rolls every ledger day with the transcript archive rule
-- (ais_transcript_file by session id, else same account and hour; see src/gateway/transcript-project.ts).
-- Existing rows in gateway_usage_projects_daily stay readable until replaced in place; the zone is served as incomplete meanwhile.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE((SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage), s.rolled_through)
    ),
    complete = false;
