-- The Gemini pool request ledger view shows agent turns only (owner rule, 5 Dec 2026: a model list or a probe is not an agent session).
-- Same columns as 0039. Rows tagged route_kind 'side' or 'account' (model lists, usage reads, Code Assist probes) are left out, so rows
-- written before the gateway stopped recording meta calls do not appear either. Old rows with a NULL route kind stay visible.
-- CREATE OR REPLACE keeps the grants of the dedicated read role and is safe to run again. The route kind stays out of the column list.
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
  AND ts >= now() - interval '30 days'
  AND (route_kind IS NULL OR route_kind = 'model');
