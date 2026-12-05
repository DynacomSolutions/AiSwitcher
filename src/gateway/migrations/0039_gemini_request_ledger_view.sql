-- Read-only analysis view of the Gemini pool request ledger, for a dedicated read role (the cluster broker grants SELECT; this migration grants nothing and creates no role).
-- Rows: provider gemini, the shared agents app or a T3 pool app, last 30 days only. Other providers and other Gemini apps stay invisible.
-- Privacy: the session key is exposed as an md5 hash only (NULL stays NULL). No project, cost, route kind, credential or content column.
-- security_barrier keeps a predicate pushed down by a caller from running before the row filter, so it cannot leak other rows.
-- Plain view on the hypertable (no copy of data); the ts bound lets chunk exclusion work. CREATE OR REPLACE keeps the migration safe to run again.
CREATE OR REPLACE VIEW public.gemini_request_ledger_v WITH (security_barrier = true) AS
SELECT
  ts,
  app,
  identity AS account,
  model,
  md5(session_key) AS session_hash,
  client,
  status,
  http_status,
  input_tokens,
  cache_read_tokens,
  cache_write_tokens,
  output_tokens,
  latency_ms,
  streamed,
  tool_calls,
  tool_names,
  stop_reason
FROM public.gateway_usage
WHERE provider = 'gemini'
  AND (app = 'agents-gemini' OR app LIKE 't3-gemini-%')
  AND ts >= now() - interval '30 days';
