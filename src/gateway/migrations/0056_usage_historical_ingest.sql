-- Pre-gateway historical usage ingestion into the gateway ledger (src/gateway/historical-ingest-pg.ts).
-- Nullable historical_key with a partial unique index including the hypertable partition column ts
-- allows idempotent ON CONFLICT DO NOTHING inserts without affecting live gateway traffic.
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS historical_key text;

CREATE UNIQUE INDEX IF NOT EXISTS gateway_usage_historical_key_idx
  ON gateway_usage (ts, historical_key)
  WHERE historical_key IS NOT NULL;

-- Tracks which archived transcript files have been ingested into gateway_usage so each leader tick
-- processes only new or grown files in bounded batches.
CREATE TABLE IF NOT EXISTS gateway_usage_historical_file_state (
  file_id bigint PRIMARY KEY REFERENCES ais_transcript_file (id) ON DELETE CASCADE,
  generation integer NOT NULL,
  shipped_bytes bigint NOT NULL,
  events_ingested integer NOT NULL DEFAULT 0,
  project text,
  status text NOT NULL DEFAULT 'done',
  error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gateway_usage_historical_file_state_status_idx
  ON gateway_usage_historical_file_state (status, updated_at);

-- Tracks which gateway_usage_history generations have been reconciled into gateway_usage for
-- non-transcript providers (bedrock, grok, opencode, zai).
CREATE TABLE IF NOT EXISTS gateway_usage_historical_history_state (
  source text PRIMARY KEY,
  generation timestamptz NOT NULL,
  events_ingested integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
