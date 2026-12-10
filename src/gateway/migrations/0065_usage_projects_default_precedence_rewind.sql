-- Explicit gateway_apps.default_project now wins over inferred hour-window and app-day labels.
-- Rewind the roll-up so every historical day is recomputed with the new precedence.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
