-- A superseded host projection stays in the ledger. Only the current projection contributes to totals.
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS historical_active boolean NOT NULL DEFAULT true;
ALTER TABLE gateway_usage_historical_history_state ADD COLUMN IF NOT EXISTS input_watermark text;
ALTER TABLE gateway_usage_historical_history_state ADD COLUMN IF NOT EXISTS blocked_accounts integer NOT NULL DEFAULT 0;
ALTER TABLE gateway_usage_project_recovery_rows ADD COLUMN IF NOT EXISTS previous_session_key text;
CREATE INDEX IF NOT EXISTS gateway_usage_host_projection_idx ON gateway_usage (provider, identity, ts)
  WHERE app = 'historical-ingest' AND historical_key LIKE 'hh:%';

CREATE TABLE IF NOT EXISTS gateway_usage_history_repairs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reconcile_version integer NOT NULL,
  inputs jsonb NOT NULL,
  archive_checkpoints jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  reverted_at timestamptz
);

CREATE TABLE IF NOT EXISTS gateway_usage_history_repair_control (
  id integer PRIMARY KEY CHECK (id = 1),
  paused boolean NOT NULL DEFAULT false
);
-- Older readers still count superseded rows. Pause an upgrade with historical data until those readers have drained.
INSERT INTO gateway_usage_history_repair_control (id, paused)
SELECT 1, EXISTS (SELECT 1 FROM gateway_usage_history) OR EXISTS (
  SELECT 1 FROM gateway_usage WHERE app = 'historical-ingest' AND historical_key LIKE 'hh:%'
) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS gateway_usage_historical_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name text NOT NULL,
  operation text NOT NULL,
  repair_id bigint,
  ts timestamptz,
  historical_key text,
  old_row jsonb,
  new_row jsonb,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gateway_usage_historical_audit_repair_idx ON gateway_usage_historical_audit (repair_id, id);
CREATE INDEX IF NOT EXISTS gateway_usage_historical_audit_row_idx ON gateway_usage_historical_audit (ts, historical_key)
  WHERE table_name = 'gateway_usage' AND repair_id IS NULL;

CREATE OR REPLACE FUNCTION gateway_usage_record_historical_change() RETURNS trigger LANGUAGE plpgsql SET TimeZone = 'UTC' AS $$
DECLARE
  logical_table text := TG_ARGV[0];
  before_row jsonb;
  after_row jsonb;
  revision bigint;
  ledger_ts timestamptz;
  ledger_key text;
BEGIN
  IF TG_OP <> 'INSERT' THEN before_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN after_row := to_jsonb(NEW); END IF;
  IF before_row IS NOT DISTINCT FROM after_row THEN RETURN NULL; END IF;
  IF logical_table = 'gateway_usage_project_recovery_days' AND TG_OP = 'UPDATE' AND
     before_row - 'evaluated_at' = after_row - 'evaluated_at' THEN RETURN NULL; END IF;
  IF logical_table = 'gateway_usage' THEN
    revision := NULLIF(current_setting('ais.history_repair_id', true), '')::bigint;
    IF TG_OP = 'INSERT' AND revision IS NULL THEN RETURN NULL; END IF;
    ledger_ts := (COALESCE(after_row, before_row)->>'ts')::timestamptz;
    ledger_key := COALESCE(after_row, before_row)->>'historical_key';
  END IF;
  INSERT INTO gateway_usage_historical_audit (table_name, operation, repair_id, ts, historical_key, old_row, new_row)
    VALUES (logical_table, TG_OP, revision, ledger_ts, ledger_key, before_row, after_row);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION gateway_usage_protect_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'historical usage rows must be retained';
END;
$$;

-- This also stops an older reconciler from deleting a projection during a rolling update.
CREATE OR REPLACE TRIGGER gateway_usage_keep_host_history BEFORE DELETE ON gateway_usage FOR EACH ROW
  WHEN (OLD.app = 'historical-ingest' AND OLD.historical_key LIKE 'hh:%') EXECUTE FUNCTION gateway_usage_protect_history();
CREATE OR REPLACE TRIGGER gateway_usage_keep_snapshots BEFORE DELETE ON gateway_usage_history FOR EACH ROW
  EXECUTE FUNCTION gateway_usage_protect_history();
CREATE OR REPLACE TRIGGER gateway_usage_audit_history_insert AFTER INSERT ON gateway_usage FOR EACH ROW
  WHEN (NEW.app = 'historical-ingest' AND NEW.historical_key IS NOT NULL) EXECUTE FUNCTION gateway_usage_record_historical_change('gateway_usage');
CREATE OR REPLACE TRIGGER gateway_usage_audit_history_update AFTER UPDATE ON gateway_usage FOR EACH ROW
  WHEN (OLD.app = 'historical-ingest' AND OLD.historical_key IS NOT NULL) EXECUTE FUNCTION gateway_usage_record_historical_change('gateway_usage');
CREATE OR REPLACE TRIGGER gateway_usage_audit_snapshot_reimport AFTER UPDATE ON gateway_usage_history FOR EACH ROW
  EXECUTE FUNCTION gateway_usage_record_historical_change('gateway_usage_history');
CREATE OR REPLACE TRIGGER gateway_usage_audit_project_recovery AFTER INSERT OR UPDATE OR DELETE ON gateway_usage_project_recovery_rows FOR EACH ROW
  EXECUTE FUNCTION gateway_usage_record_historical_change('gateway_usage_project_recovery_rows');
CREATE OR REPLACE TRIGGER gateway_usage_audit_project_recovery_decisions AFTER UPDATE OR DELETE ON gateway_usage_project_recovery_days FOR EACH ROW
  EXECUTE FUNCTION gateway_usage_record_historical_change('gateway_usage_project_recovery_days');
CREATE OR REPLACE TRIGGER gateway_usage_audit_transcript_attribution AFTER UPDATE OF detected_project ON ais_transcript_file FOR EACH ROW
  WHEN (OLD.detected_project IS DISTINCT FROM NEW.detected_project) EXECUTE FUNCTION gateway_usage_record_historical_change('ais_transcript_file');
CREATE OR REPLACE TRIGGER gateway_usage_audit_session_attribution AFTER UPDATE OF project, cwd, parent_ref ON ais_session_file FOR EACH ROW
  WHEN ((OLD.project, OLD.cwd, OLD.parent_ref) IS DISTINCT FROM (NEW.project, NEW.cwd, NEW.parent_ref))
  EXECUTE FUNCTION gateway_usage_record_historical_change('ais_session_file');

-- A repeated import has no completion manifest. Keep the accepted row if any
-- counter or the coverage shrinks, and retain the whole rejected version.
CREATE OR REPLACE FUNCTION gateway_usage_keep_complete_snapshot() RETURNS trigger LANGUAGE plpgsql SET TimeZone = 'UTC' AS $$
BEGIN
  IF OLD.source IN ('host-snapshot-daily', 'host-snapshot-daily-tokens', 'host-snapshot-models') AND (
    NEW.input_tokens < OLD.input_tokens OR NEW.output_tokens < OLD.output_tokens OR
    NEW.cache_read_tokens < OLD.cache_read_tokens OR NEW.cache_write_tokens < OLD.cache_write_tokens OR
    NEW.messages < OLD.messages OR NEW.est_cost_usd < OLD.est_cost_usd OR
    (OLD.first_day IS NOT NULL AND (NEW.first_day IS NULL OR NEW.first_day > OLD.first_day)) OR
    (OLD.last_day IS NOT NULL AND (NEW.last_day IS NULL OR NEW.last_day < OLD.last_day)) OR
    NEW.zone IS DISTINCT FROM OLD.zone OR NEW.day IS DISTINCT FROM OLD.day OR NEW.model IS DISTINCT FROM OLD.model
  ) THEN
    INSERT INTO gateway_usage_historical_audit (table_name, operation, old_row, new_row)
    VALUES ('gateway_usage_history', 'REJECTED_UPDATE', to_jsonb(OLD), to_jsonb(NEW));
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER gateway_usage_snapshot_no_regression BEFORE UPDATE ON gateway_usage_history FOR EACH ROW
  EXECUTE FUNCTION gateway_usage_keep_complete_snapshot();

-- Older archival writers cannot atomically transfer usage out of the host projection.
CREATE OR REPLACE FUNCTION gateway_usage_guard_history_writer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('ais.history_writer', true) = '14' THEN RETURN NEW; END IF;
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

CREATE OR REPLACE TRIGGER gateway_usage_guard_history_insert BEFORE INSERT ON gateway_usage FOR EACH ROW
  WHEN (NEW.app = 'historical-ingest' AND (NEW.historical_key LIKE 'hh:%' OR NEW.historical_key LIKE 'tr:%'))
  EXECUTE FUNCTION gateway_usage_guard_history_writer();

CREATE OR REPLACE TRIGGER gateway_usage_guard_history_reactivation BEFORE UPDATE ON gateway_usage FOR EACH ROW
  WHEN (NEW.app = 'historical-ingest' AND (
    (NEW.historical_key LIKE 'hh:%' AND NEW.historical_active <> OLD.historical_active) OR
    (NEW.historical_key LIKE 'tr:%' AND NEW.historical_active AND NOT OLD.historical_active)
  ))
  EXECUTE FUNCTION gateway_usage_guard_history_writer();

CREATE OR REPLACE VIEW public.gateway_usage_counts_v WITH (security_barrier = true) AS
SELECT
  (ts AT TIME ZONE 'Asia/Bangkok')::date AS day_ict,
  provider,
  status,
  route_kind,
  (input_tokens = 0 AND output_tokens = 0 AND cache_read_tokens = 0 AND cache_write_tokens = 0) AS zero_tokens,
  session_key IS NOT NULL AS has_session,
  count(*) AS requests,
  sum(input_tokens)::bigint AS input_tokens,
  sum(output_tokens)::bigint AS output_tokens,
  sum(cache_read_tokens)::bigint AS cache_read_tokens,
  sum(cache_write_tokens)::bigint AS cache_write_tokens,
  sum(coalesce(est_cost_usd, 0)) AS est_cost_usd
FROM public.gateway_usage
WHERE ts >= now() - interval '35 days' AND historical_active
GROUP BY 1, 2, 3, 4, 5, 6;
