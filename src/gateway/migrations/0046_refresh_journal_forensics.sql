-- Forensics for a lost login: which replica and which pod start wrote a claim, in what order inside that process, and which
-- replica resolved it. Names and counters only, never a token. Nullable: rows from older replicas keep these empty.
ALTER TABLE gateway_refresh_journal ADD COLUMN IF NOT EXISTS replica text;
ALTER TABLE gateway_refresh_journal ADD COLUMN IF NOT EXISTS pod_started_at timestamptz;
ALTER TABLE gateway_refresh_journal ADD COLUMN IF NOT EXISTS seq bigint;
ALTER TABLE gateway_refresh_journal ADD COLUMN IF NOT EXISTS resolved_replica text;
ALTER TABLE gateway_refresh_journal ADD COLUMN IF NOT EXISTS resolved_seq bigint;
ALTER TABLE gateway_refresh_journal ADD COLUMN IF NOT EXISTS attempt_id text;
