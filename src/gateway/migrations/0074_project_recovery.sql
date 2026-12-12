-- Astra Loop 6, part 2: recovery of the project of historical usage rows from stored evidence (`project-recovery-pg.ts`).
-- Additive only. The recovery pass changes ONLY the `project` of blank `tr:` rows, never tokens, costs, keys or a non-blank project. Every change is recorded in `gateway_usage_project_recovery_rows`.
--
-- One state row: the pass version, the cursor (next UTC day, and the keyset inside that day for a day with more sessions than one pass can
-- read) and the adaptive work size (halved after a timeout, doubled back after a pass that ends in time). A higher version in the code
-- reads every day again.
CREATE TABLE IF NOT EXISTS gateway_usage_project_recovery_state (
  id int PRIMARY KEY CHECK (id = 1),
  version int NOT NULL,
  done_through date,
  resume_provider text,
  resume_identity text,
  resume_session text,
  work_budget int,
  -- The background sweep that reads old days again (late evidence): next day and the time of its last step.
  sweep_day date,
  sweep_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Provenance: one row per ledger row that the pass changed. It names the row (the unique ledger key), the label written and the values
-- that the pass proved. Only blank rows are written, so the value before was always blank. A re-evaluation or a roll back touches a row only
-- while its project still equals `label`: a label that someone else changed since is never overwritten, and its provenance row is dropped.
CREATE TABLE IF NOT EXISTS gateway_usage_project_recovery_rows (
  historical_key text NOT NULL,
  ts timestamptz NOT NULL,
  provider text NOT NULL,
  identity text NOT NULL,
  session_key text NOT NULL,
  label text NOT NULL,
  -- The project the row had before (blank) and whether the pass also filled a missing session_key from the row's own key.
  previous_project text,
  key_recovered boolean NOT NULL DEFAULT false,
  version int NOT NULL,
  written_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (historical_key, ts)
);
CREATE INDEX IF NOT EXISTS gateway_usage_project_recovery_rows_ts_idx ON gateway_usage_project_recovery_rows (ts);

-- The last decision for one (UTC day, provider, identity, session). The session is always the one that the row's own key proves, so two
-- accounts or two tools that reuse a session id never share a decision.
CREATE TABLE IF NOT EXISTS gateway_usage_project_recovery_days (
  day date NOT NULL,
  provider text NOT NULL,
  identity text NOT NULL,
  session_key text NOT NULL,
  category text NOT NULL,
  label text,
  archived boolean NOT NULL DEFAULT false,
  version int NOT NULL,
  evaluated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, provider, identity, session_key)
);

-- Aggregate counts by UTC day, provider and category. No session id, identity, folder or label is stored here. A day is recomputed whole
-- from the ledger each time it is read, so the counts never drift. The categories add up to every historical `tr:` and `hh:` row of
-- the day that are blank or recovered by the pass (priced or not, billable or not). `session_days` counts distinct sessions of that day, so a month adds a session once per day.
CREATE TABLE IF NOT EXISTS gateway_usage_project_recovery_stats (
  day date NOT NULL,
  provider text NOT NULL,
  category text NOT NULL,
  session_days bigint NOT NULL DEFAULT 0,
  rows bigint NOT NULL DEFAULT 0,
  unpriced_rows bigint NOT NULL DEFAULT 0,
  nonbillable_rows bigint NOT NULL DEFAULT 0,
  tokens bigint NOT NULL DEFAULT 0,
  est_cost_usd double precision NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider, category)
);
