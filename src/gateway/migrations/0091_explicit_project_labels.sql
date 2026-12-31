-- Plain (non-hypertable, never compressed) table storing live explicit X-AIS-Project labels
-- maintained at write time so loadExplicitHeaderLabels avoids scanning legacy compressed
-- gateway_usage chunks (which triggers a PostgreSQL 17 + TimescaleDB 2.32.3 SIGSEGV).
-- Do NOT query or scan gateway_usage in this migration.
CREATE TABLE IF NOT EXISTS gateway_explicit_project_labels (
  project text PRIMARY KEY,
  last_seen_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS gateway_explicit_project_labels_last_seen_idx
  ON gateway_explicit_project_labels (last_seen_at DESC);
