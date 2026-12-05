-- The cluster broker grants SELECT on these read-only views. This migration grants nothing and creates no role.
-- PostgreSQL checks the querying role's activity privileges. The owner needs no extra grant to see its own sessions.
-- The cluster controls pg_read_all_stats, which lets the reader see other roles' session details.
-- A restricted reader still sees application names, but PostgreSQL hides the state and backend type.
-- Count unknown backend types in the hidden group. This group can include workers connected to the current database.
CREATE OR REPLACE VIEW public.pg_connection_counts_v WITH (security_barrier = true) AS
SELECT
  coalesce(nullif(application_name, ''), '(empty)') AS application_name,
  coalesce(state, '(hidden)') AS state,
  state IS NOT NULL AS details_visible,
  count(*) AS connections
FROM pg_catalog.pg_stat_activity
WHERE datname = current_database()
  AND (backend_type = 'client backend' OR backend_type IS NULL)
GROUP BY 1, 2, 3;

-- Use a plain view with a timestamp bound so TimescaleDB can exclude older chunks.
CREATE OR REPLACE VIEW public.gateway_usage_counts_v WITH (security_barrier = true) AS
SELECT
  (ts AT TIME ZONE 'Asia/Bangkok')::date AS day_ict,
  provider,
  status,
  route_kind,
  (input_tokens = 0 AND output_tokens = 0 AND cache_read_tokens = 0 AND cache_write_tokens = 0) AS zero_tokens,
  session_key IS NOT NULL AS has_session,
  count(*) AS requests,
  sum(input_tokens)::bigint AS input_tokens,
  sum(output_tokens)::bigint AS output_tokens,
  sum(cache_read_tokens)::bigint AS cache_read_tokens,
  sum(cache_write_tokens)::bigint AS cache_write_tokens,
  sum(coalesce(est_cost_usd, 0)) AS est_cost_usd
FROM public.gateway_usage
WHERE ts >= now() - interval '35 days'
GROUP BY 1, 2, 3, 4, 5, 6;
