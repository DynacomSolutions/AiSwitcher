-- Version of the project attribution each session-archive file got. A finished session that found no project at an
-- older version is read again, so new evidence (git remote, alternate paths, parent session) can label its rows.
ALTER TABLE gateway_usage_historical_session_state
  ADD COLUMN IF NOT EXISTS attribution_version integer NOT NULL DEFAULT 1;

-- Recovered project labels, the daily Bedrock split and cleaned repository labels (no `.git` suffix, no documentation
-- paths, no `.gitignore` or `node_modules.*` folders) change the roll-up: recompute every historical day.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
