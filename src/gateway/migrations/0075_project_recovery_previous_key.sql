-- Preserve the exact missing session key value when recovery fills it.
-- Earlier provenance recorded only whether recovery filled the key. Restore NULL for those rows.
ALTER TABLE gateway_usage_project_recovery_rows ADD COLUMN IF NOT EXISTS previous_session_key text;
