-- Add detected_project to ais_transcript_file so transcript-ship can persist exact org/repo labels
-- for tools whose path does not encode a working directory (such as Antigravity/Gemini, Codex and Kimi),
-- and rewind gateway_usage_projects_state by 14 days so the leader re-rolls the 7d/14d views on rollout.
ALTER TABLE ais_transcript_file ADD COLUMN IF NOT EXISTS detected_project text;

UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      GREATEST(
        (now() AT TIME ZONE s.zone)::date - 14,
        COALESCE((SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage), (now() AT TIME ZONE s.zone)::date - 14)
      )
    ),
    complete = false;
