-- Transcript archive: parts are age encrypted (a transcript can hold secrets). `stored_sha256` is the SHA-256 of the stored
-- (encrypted) object; `sha256` stays the hash of the plain bytes. Both are checked on read. `encrypted` is false only for a
-- part stored before this migration (gzip only). Additive.
ALTER TABLE ais_transcript_part ADD COLUMN IF NOT EXISTS stored_sha256 text;
ALTER TABLE ais_transcript_part ADD COLUMN IF NOT EXISTS encrypted boolean NOT NULL DEFAULT false;
