-- Rebuild the daily project labels with account-scoped and event-scoped evidence.
-- Keep existing report rows readable until the rollup replaces them.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE((SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage), s.rolled_through)
    ),
    project_data_from = NULL,
    complete = false;
