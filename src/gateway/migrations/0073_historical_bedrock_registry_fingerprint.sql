-- Fingerprint of the Bedrock identity registry used by the last host-history reconcile.
-- A changed registry (or one that became available) triggers one more reconcile.
-- Existing rows get the empty value, which never equals a computed fingerprint.
ALTER TABLE gateway_usage_historical_history_state
  ADD COLUMN IF NOT EXISTS bedrock_registry_fingerprint text NOT NULL DEFAULT '';
