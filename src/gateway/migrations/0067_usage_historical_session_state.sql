-- Pre-gateway historical usage from the session archive (ais_session_file), which holds sessions from months
-- that ais_transcript_file never shipped. Mirrors gateway_usage_historical_file_state: one row per session file
-- that the console ingest pass has read at its current generation and byte size. Events use the same
-- historical_key (tr:...) as transcript ingestion, so a session present in both archives is counted once.
CREATE TABLE IF NOT EXISTS gateway_usage_historical_session_state (
  file_id bigint PRIMARY KEY REFERENCES ais_session_file (id) ON DELETE CASCADE,
  tool text NOT NULL,
  identity text,
  session_key text NOT NULL,
  generation integer NOT NULL,
  committed_bytes bigint NOT NULL,
  events_ingested integer NOT NULL DEFAULT 0,
  project text,
  status text NOT NULL DEFAULT 'done',
  error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gateway_usage_historical_session_state_status_idx
  ON gateway_usage_historical_session_state (status, updated_at);

-- Host-history residuals are deducted by the amount of transcript coverage, so the next reconcile must see the
-- recovered session events.
DELETE FROM gateway_usage_historical_history_state;
