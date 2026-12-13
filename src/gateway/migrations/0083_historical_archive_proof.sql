-- Archive proof that Bedrock shares use for missing Codex session references.
-- One dependency row per (account, session) that a pending ledger row names, plus targeted dirty markers.
-- The reconciler rechecks only marked rows, so an idle tick reads no archive and no ledger rows.
-- Additive only: no existing row, column or trigger changes, and nothing is backfilled here.
-- Older readers ignore all three tables.

-- One sequence gives every new pair and every marker its own version, so no two pairs (even a dropped pair and its replacement) ever share one.
CREATE SEQUENCE IF NOT EXISTS gateway_usage_archive_proof_version_seq;

CREATE TABLE IF NOT EXISTS gateway_usage_archive_proof (
  identity     text NOT NULL,
  session      text NOT NULL,
  -- NULL until the archive was read for this pair.
  archived     boolean,
  -- The archive side changed (or the pair is new) since `archived` was read.
  dirty        boolean NOT NULL DEFAULT true,
  -- A ledger row of the pair stopped being pending or was deleted. The pair may no longer be a dependency.
  ledger_dirty boolean NOT NULL DEFAULT false,
  -- A new pair and every marker take the next value of the sequence (never reused, never repeated across pairs). A reader stores a result,
  -- or drops the pair, only if the version is still the one it saw before it read: a replacement pair can never match an old read.
  version      bigint NOT NULL DEFAULT nextval('gateway_usage_archive_proof_version_seq'),
  checked_at   timestamptz,
  PRIMARY KEY (identity, session)
);
CREATE INDEX IF NOT EXISTS gateway_usage_archive_proof_session_idx ON gateway_usage_archive_proof (session);
CREATE INDEX IF NOT EXISTS gateway_usage_archive_proof_open_idx ON gateway_usage_archive_proof (identity) WHERE dirty OR ledger_dirty;

-- An account is seeded after one scan of its pending ledger rows. Later changes reach the table through the triggers below.
CREATE TABLE IF NOT EXISTS gateway_usage_archive_proof_seed (
  identity  text PRIMARY KEY,
  seeded_at timestamptz NOT NULL DEFAULT now()
);

-- The account names and the proof digest of the last complete publication.
CREATE TABLE IF NOT EXISTS gateway_usage_archive_proof_publication (
  id           smallint PRIMARY KEY CHECK (id = 1),
  names        text[] NOT NULL DEFAULT '{}',
  digest       text NOT NULL DEFAULT '',
  published_at timestamptz NOT NULL DEFAULT now()
);

-- The session of a ledger row that needs archive proof, or NULL. Keep it equal to `historicalSessionProof` in project-recovery-pg.ts
-- (a test pins both): the key names its own provider and account, and the session id is well formed.
CREATE OR REPLACE FUNCTION gateway_usage_archive_proof_session(
  active boolean, ident text, hist_key text, session_key text, project text, cost double precision
) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT s.session
  FROM (SELECT substr(hist_key, length('tr:codex:' || ident || ':') + 1) AS rest) k
  CROSS JOIN LATERAL (SELECT split_part(k.rest, ':', 1) AS session) s
  WHERE active AND ident <> '' AND COALESCE(cost, 0) = 0
    AND (session_key IS NULL OR session_key ~ '^[[:space:]]*$')
    AND NULLIF(btrim(project), '') IS NOT NULL
    AND starts_with(hist_key, 'tr:codex:' || ident || ':')
    AND strpos(k.rest, ':') BETWEEN 1 AND length(k.rest) - 1
    AND s.session ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{5,127}$'
$$;

-- Ledger side: a new or changed pending row adds its pair. A row that stops being pending marks its pair for a recheck.
CREATE OR REPLACE FUNCTION gateway_usage_track_archive_proof() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_session text;
  new_session text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_session := gateway_usage_archive_proof_session(OLD.historical_active, OLD.identity, OLD.historical_key, OLD.session_key, OLD.project, OLD.est_cost_usd);
  END IF;
  IF TG_OP <> 'DELETE' THEN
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

CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_insert AFTER INSERT ON gateway_usage FOR EACH ROW
  WHEN (NEW.app = 'historical-ingest' AND NEW.provider = 'codex' AND NEW.historical_active AND NEW.historical_key LIKE 'tr:codex:%')
  EXECUTE FUNCTION gateway_usage_track_archive_proof();
CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_update AFTER UPDATE ON gateway_usage FOR EACH ROW
  WHEN ((OLD.app = 'historical-ingest' AND OLD.provider = 'codex' AND OLD.historical_key LIKE 'tr:codex:%') AND
        (OLD.historical_active, OLD.identity, OLD.historical_key, OLD.session_key, OLD.project, OLD.est_cost_usd) IS DISTINCT FROM
        (NEW.historical_active, NEW.identity, NEW.historical_key, NEW.session_key, NEW.project, NEW.est_cost_usd))
  EXECUTE FUNCTION gateway_usage_track_archive_proof();
CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_delete AFTER DELETE ON gateway_usage FOR EACH ROW
  WHEN (OLD.app = 'historical-ingest' AND OLD.provider = 'codex' AND OLD.historical_active AND OLD.historical_key LIKE 'tr:codex:%')
  EXECUTE FUNCTION gateway_usage_track_archive_proof();

-- Archive side: mark the dependent pairs of one session. `who` limits the mark to one account when the writer names it.
-- The archive proof of a Codex session is: a session file of the account (named by its identity column or derived from its place)
-- or a transcript file of the account. A path row alone never changes the proof.
CREATE OR REPLACE FUNCTION gateway_usage_mark_archive_proof(ref text, who text) RETURNS void LANGUAGE sql AS $$
  UPDATE gateway_usage_archive_proof SET dirty = true, version = nextval('gateway_usage_archive_proof_version_seq')
  WHERE session = ref AND (NULLIF(btrim(who), '') IS NULL OR identity IN (who, btrim(who)))
$$;

CREATE OR REPLACE FUNCTION gateway_usage_archive_proof_session_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.kind = 'codex' THEN PERFORM gateway_usage_mark_archive_proof(OLD.session_ref, OLD.identity); END IF;
  IF TG_OP <> 'DELETE' AND NEW.kind = 'codex' THEN PERFORM gateway_usage_mark_archive_proof(NEW.session_ref, NEW.identity); END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION gateway_usage_archive_proof_transcript() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.tool = 'codex' THEN PERFORM gateway_usage_mark_archive_proof(OLD.session_id, OLD.identity); END IF;
  IF TG_OP <> 'DELETE' AND NEW.tool = 'codex' THEN PERFORM gateway_usage_mark_archive_proof(NEW.session_id, NEW.identity); END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_session_insert AFTER INSERT ON ais_session_file FOR EACH ROW
  WHEN (NEW.kind = 'codex') EXECUTE FUNCTION gateway_usage_archive_proof_session_file();
CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_session_delete AFTER DELETE ON ais_session_file FOR EACH ROW
  WHEN (OLD.kind = 'codex') EXECUTE FUNCTION gateway_usage_archive_proof_session_file();
CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_session_update AFTER UPDATE OF kind, session_ref, identity, root, rel_path, pool ON ais_session_file FOR EACH ROW
  WHEN ((OLD.kind = 'codex' OR NEW.kind = 'codex') AND
        (OLD.kind, OLD.session_ref, OLD.identity, OLD.root, OLD.rel_path, OLD.pool) IS DISTINCT FROM
        (NEW.kind, NEW.session_ref, NEW.identity, NEW.root, NEW.rel_path, NEW.pool))
  EXECUTE FUNCTION gateway_usage_archive_proof_session_file();

CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_transcript_insert AFTER INSERT ON ais_transcript_file FOR EACH ROW
  WHEN (NEW.tool = 'codex') EXECUTE FUNCTION gateway_usage_archive_proof_transcript();
CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_transcript_delete AFTER DELETE ON ais_transcript_file FOR EACH ROW
  WHEN (OLD.tool = 'codex') EXECUTE FUNCTION gateway_usage_archive_proof_transcript();
CREATE OR REPLACE TRIGGER gateway_usage_archive_proof_transcript_update AFTER UPDATE OF tool, identity, session_id ON ais_transcript_file FOR EACH ROW
  WHEN ((OLD.tool = 'codex' OR NEW.tool = 'codex') AND
        (OLD.tool, OLD.identity, OLD.session_id) IS DISTINCT FROM (NEW.tool, NEW.identity, NEW.session_id))
  EXECUTE FUNCTION gateway_usage_archive_proof_transcript();
