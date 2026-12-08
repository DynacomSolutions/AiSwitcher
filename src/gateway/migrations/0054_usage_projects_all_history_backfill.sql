-- Index active transcript and session windows for fast time-window project attribution,
-- and rewind EVERY gateway_usage_projects_state row to the earliest day in gateway_usage
-- so the leader re-rolls ALL historical days in bounded day-batches (not just 14 days).
-- Existing rows in gateway_usage_projects_daily stay readable until replaced in place.
CREATE INDEX IF NOT EXISTS ais_transcript_file_tool_window
  ON ais_transcript_file (tool, last_event_at DESC NULLS LAST)
  WHERE COALESCE(detected_project, '') <> '' OR project_key <> '_';

CREATE INDEX IF NOT EXISTS ais_session_file_kind_window
  ON ais_session_file (kind, updated_at DESC NULLS LAST)
  WHERE project IS NOT NULL OR cwd IS NOT NULL;

UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE((SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage), s.rolled_through)
    ),
    complete = false;
