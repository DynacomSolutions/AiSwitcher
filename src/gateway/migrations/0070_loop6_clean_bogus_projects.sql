-- Astra Loop 6, part 1: clear the bogus project labels that the old attribution wrote, and re-resolve them cleanly.
--
-- The old rules read any `.worktrees/<a>/<b>/<c>` folder (also a repo-local worktree) as `<org>/<task>/<repo>` and learned owners from the
-- rolled-up table, so folder names (`apps`, `packages`, image names, tool folders, file names) became repository labels. The fixed rules
-- trust a label only when an EXPLICIT source names its owner: the `X-AIS-Project` header of a live request, an app default project, or a
-- canonical `repositories/<org>/<repo>` folder. This migration blanks the labels that fail that test and sends the files that held them back
-- through the ingest. Tokens, costs and requests are never changed: only the project column.

-- One-time cleanup in one transaction: allow it more time than a normal statement.
SET LOCAL statement_timeout = 900000;
-- Wait at most 60 s for an in-flight ingest tick of an older pod, then hold the ingest lock (HISTORICAL_INGEST_LOCK_KEY) until commit.
SET LOCAL lock_timeout = '60s';
SELECT pg_advisory_xact_lock(7410160);

CREATE TEMP TABLE loop6_known_orgs (owner_name text PRIMARY KEY) ON COMMIT DROP;
CREATE TEMP TABLE loop6_explicit_labels (label text PRIMARY KEY) ON COMMIT DROP;
CREATE TEMP TABLE loop6_bogus (label text PRIMARY KEY) ON COMMIT DROP;
CREATE TEMP TABLE loop6_blanked_sessions (provider text, identity text, session_key text) ON COMMIT DROP;

-- Explicit labels: live request headers, app default projects, canonical repository and task-worktree folders.
INSERT INTO loop6_explicit_labels (label)
SELECT DISTINCT lower(trim(project)) FROM gateway_usage
WHERE COALESCE(app, '') <> 'historical-ingest' AND project LIKE '%/%'
ON CONFLICT DO NOTHING;

INSERT INTO loop6_explicit_labels (label)
SELECT DISTINCT lower(trim(default_project)) FROM gateway_apps
WHERE default_project LIKE '%/%'
ON CONFLICT DO NOTHING;

INSERT INTO loop6_explicit_labels (label)
SELECT DISTINCT lower(regexp_replace(cwd, '^.*/repositories/([^./][^/]*)/(\.?[a-zA-Z0-9_-][^/]*)(/.*)?$', '\1/\2'))
FROM ais_session_file
WHERE cwd ~ '/repositories/[^./][^/]*/\.?[a-zA-Z0-9_-]'
ON CONFLICT DO NOTHING;

INSERT INTO loop6_explicit_labels (label)
SELECT DISTINCT lower(regexp_replace(cwd, '^.*/repositories/\.worktrees/([^./][^/]*)/[^/]+/(\.?[a-zA-Z0-9_-][^/]*)(/.*)?$', '\1/\2'))
FROM ais_session_file
WHERE cwd ~ '/repositories/\.worktrees/[^./][^/]*/[^/]+/\.?[a-zA-Z0-9_-]'
ON CONFLICT DO NOTHING;

INSERT INTO loop6_known_orgs (owner_name)
SELECT DISTINCT split_part(label, '/', 1) FROM loop6_explicit_labels
ON CONFLICT DO NOTHING;

-- A label is bogus when it is not explicit AND (its owner is not a known owner, the owner is digits only, or the repository is a
-- dot-prefixed tool folder or a file name).
INSERT INTO loop6_bogus (label)
SELECT l.label FROM (
  SELECT lower(trim(project)) AS label FROM gateway_usage
   WHERE app = 'historical-ingest' AND historical_key LIKE 'tr:%' AND COALESCE(trim(project), '') <> ''
  UNION
  SELECT lower(trim(project)) FROM ais_session_file WHERE COALESCE(trim(project), '') <> ''
  UNION
  SELECT lower(trim(detected_project)) FROM ais_transcript_file WHERE COALESCE(trim(detected_project), '') <> ''
  UNION
  SELECT lower(trim(project)) FROM gateway_usage_historical_session_state WHERE COALESCE(trim(project), '') <> ''
  UNION
  SELECT lower(trim(project)) FROM gateway_usage_historical_file_state WHERE COALESCE(trim(project), '') <> ''
) l
WHERE NOT EXISTS (SELECT 1 FROM loop6_explicit_labels e WHERE e.label = l.label)
  AND (
    NOT EXISTS (SELECT 1 FROM loop6_known_orgs k WHERE k.owner_name = split_part(l.label, '/', 1))
    OR split_part(l.label, '/', 1) ~ '^[0-9]+$'
    OR substring(l.label from '[^/]+$') ~ '^\.'
    OR substring(l.label from '[^/]+$') ~ '\.(ya?ml|json|jsonc|lock|lockb|toml|npmrc|env|log|md|txt)$'
    OR substring(l.label from '[^/]+$') IN ('bun.lock', 'bun.lockb', 'package.json', 'tsconfig.json')
  )
ON CONFLICT DO NOTHING;

-- 1. Blank the labels of historical transcript rows (never a live header label) and remember which sessions they belong to.
WITH blanked AS (
  UPDATE gateway_usage g
  SET project = NULL
  WHERE g.app = 'historical-ingest'
    AND g.historical_key LIKE 'tr:%'
    AND g.project IS NOT NULL
    AND lower(trim(g.project)) IN (SELECT label FROM loop6_bogus)
  RETURNING g.provider, g.identity, g.session_key
)
INSERT INTO loop6_blanked_sessions (provider, identity, session_key)
SELECT DISTINCT provider, identity, session_key FROM blanked WHERE session_key IS NOT NULL;

-- 2. Blank the labels the archives stored. The metadata time moves so the rollup recomputes the days these files cover.
UPDATE ais_transcript_file
SET detected_project = NULL, metadata_updated_at = now()
WHERE detected_project IS NOT NULL AND lower(trim(detected_project)) IN (SELECT label FROM loop6_bogus);

UPDATE ais_session_file
SET project = NULL
WHERE project IS NOT NULL AND lower(trim(project)) IN (SELECT label FROM loop6_bogus);

-- 3. Send the affected files back through the ingest. A session record re-reads when its stored project is empty and its attribution
--    version is older (HISTORICAL_SESSION_ATTRIBUTION_VERSION 3); a transcript file re-reads when its state row is gone. The re-read only
--    fills a blank project (`repairBlankProject`): it never changes tokens, costs or a label that is already set.
UPDATE gateway_usage_historical_session_state s
SET project = NULL
FROM loop6_blanked_sessions b
WHERE s.tool = b.provider AND s.identity IS NOT DISTINCT FROM b.identity AND s.session_key = b.session_key;

UPDATE gateway_usage_historical_session_state
SET project = NULL
WHERE project IS NOT NULL AND lower(trim(project)) IN (SELECT label FROM loop6_bogus);

DELETE FROM gateway_usage_historical_file_state s
USING ais_transcript_file f, loop6_blanked_sessions b
WHERE s.file_id = f.id AND f.tool = b.provider AND f.identity = b.identity AND f.session_id = b.session_key;

DELETE FROM gateway_usage_historical_file_state
WHERE project IS NOT NULL AND lower(trim(project)) IN (SELECT label FROM loop6_bogus);

-- 4. The host-history reconcile (version 10) and the attribution rules changed: recompute every historical day of the rollup.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
