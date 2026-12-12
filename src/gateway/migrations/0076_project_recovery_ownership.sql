-- Serialize with historical workers before changing ownership tables.
SELECT pg_advisory_xact_lock(7410160);
SET LOCAL ais.project_recovery_protocol = '2';

-- Preserve provenance when recovery releases a row. An unknown key stays unknown across algorithm versions.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute WHERE attrelid = 'gateway_usage_project_recovery_rows'::regclass
      AND attname = 'previous_key_known' AND NOT attisdropped
  ) THEN
    ALTER TABLE gateway_usage_project_recovery_rows
      ADD COLUMN previous_key_known boolean NOT NULL DEFAULT false;

    -- Only pre-ownership provenance can infer certainty from a non-null value.
    UPDATE gateway_usage_project_recovery_rows
    SET previous_key_known = true WHERE previous_session_key IS NOT NULL;
  END IF;
END;
$$;

ALTER TABLE gateway_usage_project_recovery_rows
  ADD COLUMN IF NOT EXISTS disposition text NOT NULL DEFAULT 'active'
    CHECK (disposition IN ('active', 'retracted', 'manual_override'));

CREATE TABLE IF NOT EXISTS gateway_usage_project_recovery_row_history (
  historical_key text NOT NULL,
  ts timestamptz NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provenance jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS gateway_usage_project_recovery_row_history_key_idx
  ON gateway_usage_project_recovery_row_history (historical_key, ts);

CREATE OR REPLACE FUNCTION archive_project_recovery_provenance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO gateway_usage_project_recovery_row_history (historical_key, ts, provenance)
  VALUES (OLD.historical_key, OLD.ts, to_jsonb(OLD));
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER archive_project_recovery_provenance
AFTER UPDATE ON gateway_usage_project_recovery_rows
FOR EACH ROW EXECUTE FUNCTION archive_project_recovery_provenance();
