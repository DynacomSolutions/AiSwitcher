-- Preserve provenance when recovery releases a row. An unknown key stays unknown across algorithm versions.
ALTER TABLE gateway_usage_project_recovery_rows
  ADD COLUMN previous_key_known boolean NOT NULL DEFAULT false,
  ADD COLUMN disposition text NOT NULL DEFAULT 'active'
    CHECK (disposition IN ('active', 'retracted', 'manual_override'));

-- A non-null value proves that the earlier pass captured it.
UPDATE gateway_usage_project_recovery_rows
SET previous_key_known = true WHERE previous_session_key IS NOT NULL;

CREATE TABLE gateway_usage_project_recovery_row_history (
  historical_key text NOT NULL,
  ts timestamptz NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provenance jsonb NOT NULL
);
CREATE INDEX gateway_usage_project_recovery_row_history_key_idx
  ON gateway_usage_project_recovery_row_history (historical_key, ts);

CREATE FUNCTION archive_project_recovery_provenance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO gateway_usage_project_recovery_row_history (historical_key, ts, provenance)
  VALUES (OLD.historical_key, OLD.ts, to_jsonb(OLD));
  RETURN NULL;
END;
$$;

CREATE TRIGGER archive_project_recovery_provenance
AFTER UPDATE ON gateway_usage_project_recovery_rows
FOR EACH ROW EXECUTE FUNCTION archive_project_recovery_provenance();
