-- Idempotency keys for out-of-band agy telemetry usage ingest (POST /telemetry/agy/usage).
-- Stored in a small dedicated table so deduplication works across any event timestamp
-- without altering or locking the gateway_usage hypertable.
CREATE TABLE IF NOT EXISTS gateway_agy_telemetry_events (
  event_key text PRIMARY KEY,
  identity text NOT NULL,
  session_id text NOT NULL,
  invocation_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gateway_agy_telemetry_events_received_idx
  ON gateway_agy_telemetry_events (received_at);
