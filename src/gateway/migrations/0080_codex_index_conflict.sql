-- Older Codex indexers read cwd and remoteProject from v1 state, even when the header marks a conflict.
-- Move both values to fields those readers ignore. Leave the projected evidence of existing rows intact.
CREATE OR REPLACE FUNCTION ais_session_guard_codex_header_conflict() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.scan_state ? 'cwd' THEN
    NEW.scan_state := jsonb_set(NEW.scan_state - 'cwd', '{headerCwd}',
                                COALESCE(NEW.scan_state->'headerCwd', NEW.scan_state->'cwd'));
  END IF;
  IF NEW.scan_state ? 'remoteProject' THEN
    NEW.scan_state := jsonb_set(NEW.scan_state - 'remoteProject', '{headerRemoteProject}',
                                COALESCE(NEW.scan_state->'headerRemoteProject', NEW.scan_state->'remoteProject'));
  END IF;

  -- An in-flight worker can still submit fields computed from the old shape after the upgrade.
  -- Keep the existing projection on append. Manual edits outside the enrichment write still apply.
  IF NEW.indexed_bytes > OLD.indexed_bytes AND NEW.scan_state->>'metaId' = NEW.session_ref THEN
    NEW.cwd := OLD.cwd;
    NEW.project := OLD.project;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER ais_session_guard_codex_header_conflict
BEFORE UPDATE OF scan_state ON ais_session_file
FOR EACH ROW WHEN (NEW.kind = 'codex' AND NEW.scan_state->'headerProject' = 'null'::jsonb)
EXECUTE FUNCTION ais_session_guard_codex_header_conflict();

UPDATE ais_session_file SET scan_state = scan_state
WHERE kind = 'codex' AND scan_state->'headerProject' = 'null'::jsonb
  AND scan_state ?| ARRAY['cwd', 'remoteProject'];
