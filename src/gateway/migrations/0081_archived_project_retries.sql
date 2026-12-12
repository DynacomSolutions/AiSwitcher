-- An incomplete archive read stays below the completed metadata version.
-- These fields track the retry for one byte snapshot of a transcript generation.
ALTER TABLE ais_transcript_file
  ADD COLUMN IF NOT EXISTS project_scan_retry_bytes bigint,
  ADD COLUMN IF NOT EXISTS project_scan_retry_after timestamptz,
  ADD COLUMN IF NOT EXISTS project_scan_line_limit bigint;
