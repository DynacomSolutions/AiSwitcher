-- Per-attempt upstream retry metadata on the gateway usage ledger.
-- Nullable and without a default, so this is a metadata-only change on the hypertable (as route_kind in 0038).
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS attempt_number integer;
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS attempt_key text;
