-- Record partial reads in both archive import paths. The attempted limit
-- permits one retry when the configured limit increases.
ALTER TABLE gateway_usage_historical_file_state
  ADD COLUMN IF NOT EXISTS skipped_records bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS line_limit_bytes bigint NOT NULL DEFAULT 0;

ALTER TABLE gateway_usage_historical_session_state
  ADD COLUMN IF NOT EXISTS skipped_records bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS line_limit_bytes bigint NOT NULL DEFAULT 0;
