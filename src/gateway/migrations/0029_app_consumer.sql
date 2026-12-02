-- The consumer (app group) of a gateway key, e.g. keys agents-claude and agents-codex both belong to consumer "agents".
-- Nullable: code reads NULL as consumerOf(name, provider), so an old row or a replica not yet migrated still works.
-- The backfill equals consumerOf in src/gateway/types.ts: the name up to the first "-<provider>" that ends the name or is followed by "-".
-- It only touches rows that have no value, so a rerun changes nothing. The table is small, so the lock is short.
ALTER TABLE gateway_apps ADD COLUMN IF NOT EXISTS consumer text;

UPDATE gateway_apps
SET consumer = substring(name from '^(.+?)-' || provider || '(?:-|$)')
WHERE consumer IS NULL
  AND substring(name from '^(.+?)-' || provider || '(?:-|$)') IS NOT NULL;

UPDATE gateway_apps SET consumer = name WHERE consumer IS NULL;
