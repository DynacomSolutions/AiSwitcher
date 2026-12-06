-- One row per OAuth refresh attempt that reached the claim step (or was refused with a known token). It makes a dead login
-- provable from the database without pod logs. Ids, times, status codes, outcomes and 8-character fingerprint prefixes only:
-- never a token, never a URL. Written best effort by the refresh guard; the journal stays the authority for what is sent.
CREATE TABLE IF NOT EXISTS gateway_refresh_attempts (
  attempt_id uuid PRIMARY KEY,
  provider text NOT NULL,
  identity text NOT NULL,
  replica text NOT NULL,
  pod_started_at timestamptz NOT NULL,
  claim_ts timestamptz,
  send_ts timestamptz,
  response_ts timestamptz,
  status integer,
  code text,
  outcome text,
  reason text,
  old_fp text,
  new_fp text,
  duration_ms integer,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gateway_refresh_attempts_account_idx ON gateway_refresh_attempts (provider, identity, updated_at DESC);

-- Read-only view for the db-read broker: the same columns, with the free-text reason cut short.
CREATE OR REPLACE VIEW gateway_refresh_attempts_v AS
SELECT attempt_id, provider, identity, replica, pod_started_at, claim_ts, send_ts, response_ts, status, code, outcome,
       left(reason, 120) AS reason, old_fp, new_fp, duration_ms, updated_at
FROM gateway_refresh_attempts;
