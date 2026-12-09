-- Re-ingest skipped large/multi-part historical transcripts via streaming part reads,
-- re-attribute unattributed org-root claude/codex sessions using full-transcript tool_use
-- path tracking, re-ingest pool-identity transcripts around the live gateway cutover against
-- pool-member cutoffs, strip trailing prose punctuation from project labels, and bump host
-- history reconciliation to v4 so newly ingested tr: rows deduct cleanly from hh:.

-- 1. Reset transcript files previously skipped due to the removed 32 MiB / 256-part caps.
DELETE FROM gateway_usage_historical_file_state
WHERE status IN ('file_too_large', 'too_many_parts')
   OR error IN ('file_too_large', 'too_many_parts');

-- 2. Reset unattributed claude/codex historical transcript files so full-transcript tool_use
--    project tracking can attribute org-root sessions, and clear their unattributed tr: rows
--    so ON CONFLICT DO NOTHING does not block the newly attributed inserts.
WITH unattributed_files AS (
  SELECT s.file_id, f.tool, f.identity, f.session_id
  FROM gateway_usage_historical_file_state s
  JOIN ais_transcript_file f ON f.id = s.file_id
  WHERE f.tool IN ('claude', 'codex')
    AND s.status = 'done'
    AND s.error IS NULL
    AND COALESCE(s.project, '') = ''
    AND s.events_ingested > 0
),
deleted_rows AS (
  DELETE FROM gateway_usage g
  USING unattributed_files u
  WHERE g.app = 'historical-ingest'
    AND g.provider = u.tool
    AND g.identity = u.identity
    AND g.session_key = u.session_id
    AND starts_with(g.historical_key, 'tr:' || u.tool || ':' || u.identity || ':' || u.session_id || ':')
    AND COALESCE(g.project, '') = ''
)
DELETE FROM gateway_usage_historical_file_state s
USING unattributed_files u
WHERE s.file_id = u.file_id;

-- 3. Reset pool-identity transcript files that were marked post_cutoff or had events near
--    the gateway cutover so they re-ingest against the pool-member live cutoff instead of
--    the earliest pinned identity on the provider.
DELETE FROM gateway_usage_historical_file_state s
USING ais_transcript_file f
WHERE s.file_id = f.id
  AND (lower(f.identity) IN ('swap', 'pool') OR lower(f.identity) LIKE '%-pool')
  AND (
    s.error = 'post_cutoff'
    OR (
      COALESCE(f.last_event_at, f.first_event_at, f.created_at) >= '2026-11-01T00:00:00Z'::timestamptz
      AND COALESCE(f.first_event_at, f.last_event_at, f.created_at) < '2026-11-05T00:00:00Z'::timestamptz
    )
  );

-- 4. Normalize trailing prose punctuation in existing project labels so duplicate rows merge.
UPDATE gateway_usage
SET project = rtrim(project, '.,;:)]''"')
WHERE project IS NOT NULL
  AND right(project, 1) IN ('.', ',', ';', ':', ')', ']', '''', '"')
  AND rtrim(project, '.,;:)]''"') ~ '^[^/]+(/[^/]+){1,2}$'
  AND rtrim(project, '.,;:)]''"') !~* '/\.git$';

UPDATE ais_transcript_file
SET detected_project = rtrim(detected_project, '.,;:)]''"')
WHERE detected_project IS NOT NULL
  AND right(detected_project, 1) IN ('.', ',', ';', ':', ')', ']', '''', '"')
  AND rtrim(detected_project, '.,;:)]''"') ~ '^[^/]+(/[^/]+){1,2}$'
  AND rtrim(detected_project, '.,;:)]''"') !~* '/\.git$';

UPDATE gateway_usage_historical_file_state
SET project = rtrim(project, '.,;:)]''"')
WHERE project IS NOT NULL
  AND right(project, 1) IN ('.', ',', ';', ':', ')', ']', '''', '"')
  AND rtrim(project, '.,;:)]''"') ~ '^[^/]+(/[^/]+){1,2}$'
  AND rtrim(project, '.,;:)]''"') !~* '/\.git$';

-- 5. Trigger v4 host-history reconciliation and rewind the projects rollup.
UPDATE gateway_usage_historical_history_state
SET reconcile_version = LEAST(reconcile_version, 3)
WHERE reconcile_version >= 4;

UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE(
        (SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage),
        s.rolled_through
      )
    ),
    complete = false;
