-- Add an optional default_project (`org/repo`) column on gateway_apps so dedicated product apps
-- can stamp and fall back to their repository when clients omit X-AIS-Project.
-- Rewind gateway_usage_projects_state so all days re-rollup with the updated attribution logic.
ALTER TABLE gateway_apps
  ADD COLUMN IF NOT EXISTS default_project text;

UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
