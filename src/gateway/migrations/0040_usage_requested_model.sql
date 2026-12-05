-- The model name the client asked for, kept apart from `model` (the model the upstream reported in its answer).
-- Nullable and without a default, so this is a metadata-only change on the hypertable (as route_kind in 0038).
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS requested_model text;
