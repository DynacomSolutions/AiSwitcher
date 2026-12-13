-- Early installations of 0083 used non-negative counters per pair. Give them a disjoint range.
-- Installations with a sequence keep its direction and current value. Never reset existing versions.
CREATE SEQUENCE IF NOT EXISTS gateway_usage_archive_proof_version_seq INCREMENT BY -1 START WITH -1;
ALTER TABLE gateway_usage_archive_proof ALTER COLUMN version SET DEFAULT nextval('gateway_usage_archive_proof_version_seq');

CREATE OR REPLACE FUNCTION gateway_usage_mark_archive_proof(ref text, who text) RETURNS void LANGUAGE sql AS $$
  UPDATE gateway_usage_archive_proof SET dirty = true, version = nextval('gateway_usage_archive_proof_version_seq')
  WHERE session = ref AND (NULLIF(btrim(who), '') IS NULL OR identity IN (who, btrim(who)))
$$;

-- Check each image separately. A provider or app change can add or remove a dependency without changing the key.
CREATE OR REPLACE FUNCTION gateway_usage_track_archive_proof() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_session text;
  new_session text;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.app = 'historical-ingest' AND OLD.provider = 'codex' THEN
    old_session := gateway_usage_archive_proof_session(OLD.historical_active, OLD.identity, OLD.historical_key, OLD.session_key, OLD.project, OLD.est_cost_usd);
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.app = 'historical-ingest' AND NEW.provider = 'codex' THEN
    new_session := gateway_usage_archive_proof_session(NEW.historical_active, NEW.identity, NEW.historical_key, NEW.session_key, NEW.project, NEW.est_cost_usd);
    IF new_session IS NOT NULL THEN
      -- A pair in doubt that a ledger row confirms again must not be dropped by a refresh that already read it: bump its version.
      INSERT INTO gateway_usage_archive_proof (identity, session) VALUES (NEW.identity, new_session)
      ON CONFLICT (identity, session) DO UPDATE SET version = nextval('gateway_usage_archive_proof_version_seq') WHERE gateway_usage_archive_proof.ledger_dirty;
    END IF;
  END IF;
  IF old_session IS NOT NULL AND (new_session IS NULL OR NEW.identity IS DISTINCT FROM OLD.identity OR new_session <> old_session) THEN
    UPDATE gateway_usage_archive_proof SET ledger_dirty = true, version = nextval('gateway_usage_archive_proof_version_seq')
    WHERE identity = OLD.identity AND session = old_session;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_update AFTER UPDATE ON gateway_usage FOR EACH ROW
  WHEN (((OLD.app = 'historical-ingest' AND OLD.provider = 'codex' AND OLD.historical_key LIKE 'tr:codex:%') OR
         (NEW.app = 'historical-ingest' AND NEW.provider = 'codex' AND NEW.historical_key LIKE 'tr:codex:%')) AND
        (OLD.app, OLD.provider, OLD.historical_active, OLD.identity, OLD.historical_key, OLD.session_key, OLD.project, OLD.est_cost_usd) IS DISTINCT FROM
        (NEW.app, NEW.provider, NEW.historical_active, NEW.identity, NEW.historical_key, NEW.session_key, NEW.project, NEW.est_cost_usd))
  EXECUTE FUNCTION gateway_usage_track_archive_proof();
