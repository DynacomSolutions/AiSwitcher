-- Rewind gateway_usage_projects_state by 14 days so the leader re-rolls the full 7-day and 14-day windows
-- after multi-provider session enrichment and attribution improvements.
-- Existing rows in gateway_usage_projects_daily stay readable until replaced in place.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      GREATEST(
        (now() AT TIME ZONE s.zone)::date - 14,
        COALESCE((SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage), (now() AT TIME ZONE s.zone)::date - 14)
      )
    ),
    complete = false;
