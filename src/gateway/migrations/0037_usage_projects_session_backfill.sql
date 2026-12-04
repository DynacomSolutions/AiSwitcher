-- Rewind gateway_usage_projects_state so the leader re-rolls up days that hold
-- sessions in ais_session_file whose gateway_usage rows did not carry X-AIS-Project.
-- Existing rows in gateway_usage_projects_daily stay readable until replaced in place.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(LEAST(COALESCE(started_at, updated_at), COALESCE(updated_at, started_at))) AT TIME ZONE s.zone)::date - 1
           FROM ais_session_file
          WHERE project IS NOT NULL OR cwd IS NOT NULL),
        s.rolled_through
      )
    ),
    complete = false
WHERE s.complete = true
  AND EXISTS (SELECT 1 FROM ais_session_file WHERE project IS NOT NULL OR cwd IS NOT NULL);
