-- Route kind on each ledger row: 'model' for generation routes, 'account' for account and served routes, 'side' for lists, probes and other routes.
-- Nullable and without a default, so this is a metadata-only change on the hypertable (as session_key in 0011 and project in 0036).
-- Old rows keep NULL and fall back to the model/token rule in the running-agent count.
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS route_kind text;
