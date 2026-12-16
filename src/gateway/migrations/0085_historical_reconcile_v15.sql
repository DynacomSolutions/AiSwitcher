-- Allow both v14 and v15 historical writers during zero-downtime rolling updates.
CREATE OR REPLACE FUNCTION gateway_usage_guard_history_writer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('ais.history_writer', true) IN ('14', '15') THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(7410160);
  IF (
    NEW.historical_key LIKE 'hh:%' OR NEW.historical_key LIKE 'tr:codex:%' OR EXISTS (
      SELECT 1 FROM gateway_usage
      WHERE app = 'historical-ingest' AND historical_key LIKE 'hh:%' AND historical_active
        AND provider = NEW.provider
    )
  ) THEN
    RAISE EXCEPTION 'historical usage publication requires the current reconciler';
  END IF;
  RETURN NEW;
END;
$$;
