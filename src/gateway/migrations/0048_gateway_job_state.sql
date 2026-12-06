-- One row per leader job (src/gateway/jobs). It holds the switch of the job (enabled, mode), the last run, and the claim that
-- fences one run at a time across replicas and a leader overlap. Additive and safe next to an older gateway: nothing else reads it.
-- No secret in any column: `state` carries job progress only and `last_error` is cut short by the writer.
-- Reverse: DROP VIEW gateway_job_state_v; DROP TABLE gateway_job_state;
CREATE TABLE IF NOT EXISTS gateway_job_state (
  job text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT true,
  mode text NOT NULL DEFAULT 'on' CHECK (mode IN ('off', 'observe', 'on')),
  last_start_at timestamptz,
  last_ok_at timestamptz,
  last_error text,
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  claim_holder text,
  claim_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Read-only view for the db-read broker: no claim holder, the free-text error cut short.
CREATE OR REPLACE VIEW gateway_job_state_v AS
SELECT job, enabled, mode, last_start_at, last_ok_at, left(last_error, 120) AS last_error, claim_until, updated_at
FROM gateway_job_state;
