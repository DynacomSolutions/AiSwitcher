-- Tracks live in-flight model requests across gateway replicas so the Console and
-- Headlamp widgets can show active agents immediately and distinguish working vs waiting.
CREATE TABLE IF NOT EXISTS gateway_inflight_requests (
  request_id TEXT PRIMARY KEY,
  replica_id TEXT NOT NULL,
  app TEXT NOT NULL,
  provider TEXT NOT NULL,
  identity TEXT NOT NULL,
  session_key TEXT,
  model TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gateway_inflight_requests_heartbeat_idx
  ON gateway_inflight_requests (heartbeat_at);
