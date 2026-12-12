-- Serialize the protocol change with running historical workers (HISTORICAL_INGEST_LOCK_KEY).
SELECT pg_advisory_xact_lock(7410160);
SET LOCAL ais.project_recovery_protocol = '2';

ALTER TABLE gateway_usage_project_recovery_rows
  ADD COLUMN IF NOT EXISTS expected_session_key text,
  ADD COLUMN IF NOT EXISTS expected_key_known boolean NOT NULL DEFAULT false;

-- The project before recovery is also the exact expected project after retraction.
-- Older retractions prove the exact key only if recovery originally filled it.
UPDATE gateway_usage_project_recovery_rows
SET expected_key_known = true,
    expected_session_key = CASE WHEN previous_key_known THEN previous_session_key ELSE session_key END
WHERE disposition = 'retracted' AND key_recovered AND NOT expected_key_known;

-- Old passes start with a state insert. Old rollback and direct recovery writes mutate provenance
-- in the same statement as the ledger. An error aborts the whole write, including its ledger CTE.
CREATE OR REPLACE FUNCTION require_project_recovery_protocol() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('ais.project_recovery_protocol', true) IS DISTINCT FROM '2' THEN
    RAISE EXCEPTION 'historical project recovery requires write protocol 2' USING ERRCODE = '0A000';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER require_project_recovery_protocol
BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON gateway_usage_project_recovery_state
FOR EACH STATEMENT EXECUTE FUNCTION require_project_recovery_protocol();

CREATE OR REPLACE TRIGGER require_project_recovery_protocol
BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON gateway_usage_project_recovery_rows
FOR EACH STATEMENT EXECUTE FUNCTION require_project_recovery_protocol();
