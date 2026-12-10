-- Bogus repo labels (worktree subfolders, registry hosts) are no longer produced.
-- Rewind the roll-up so every historical day is recomputed and the old bogus rows leave /usage/repos.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
