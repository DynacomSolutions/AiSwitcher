-- Track transcript metadata extraction version and update time so ais-transcript-ship
-- can backfill detected_project and event timestamps for already-shipped files without
-- re-uploading parts, and the project rollup automatically re-rolls newly enriched days.
ALTER TABLE ais_transcript_file
  ADD COLUMN IF NOT EXISTS metadata_version integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS metadata_updated_at timestamptz;

CREATE INDEX IF NOT EXISTS ais_transcript_file_metadata_updated
  ON ais_transcript_file (metadata_updated_at DESC)
  WHERE metadata_updated_at IS NOT NULL;

UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE((SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage), s.rolled_through)
    ),
    complete = false;
