-- One row per console background job (the eight jobs the console starts; see CONSOLE_JOB_TABLE).
-- Additive: nothing reads it until a console asks for a lease, so an older gateway or console ignores it.
-- A lease is one row: the holder, a fencing generation and an expiry. The generation grows on every change of holder, so a
-- late write of a stale holder is refused. last_* fields are the last run report (short text, never a secret).
CREATE TABLE IF NOT EXISTS gateway_console_jobs (
  job text PRIMARY KEY,
  holder text NOT NULL,
  generation bigint NOT NULL DEFAULT 1,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz NOT NULL,
  -- observe: the job computes and logs and writes no effect. There is no off: a console job is never turned off.
  mode text NOT NULL DEFAULT 'on' CHECK (mode IN ('on', 'observe')),
  last_status text,
  last_run_at timestamptz,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Rollback: DROP TABLE IF EXISTS gateway_console_jobs; (no other object refers to it).
