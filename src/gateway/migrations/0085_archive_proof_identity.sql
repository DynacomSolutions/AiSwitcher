-- Match String.trim() in deriveSessionIdentity, including line terminators and the byte order mark.
-- A blank session account falls back to its path. Transcripts still match their exact stored identity.
CREATE OR REPLACE FUNCTION gateway_usage_mark_archive_proof(ref text, who text) RETURNS void LANGUAGE sql AS $$
  UPDATE gateway_usage_archive_proof SET dirty = true, version = nextval('gateway_usage_archive_proof_version_seq')
  FROM (SELECT btrim(who, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF') AS trimmed) account
  WHERE session = ref AND (NULLIF(account.trimmed, '') IS NULL OR identity IN (who, account.trimmed))
$$;

-- Old markers could miss a withdrawal, even if the file no longer exists. Invalidate cached answers once.
-- Advance the version so a refresh that started before the upgrade cannot clear this marker.
UPDATE gateway_usage_archive_proof SET dirty = true, version = nextval('gateway_usage_archive_proof_version_seq');
