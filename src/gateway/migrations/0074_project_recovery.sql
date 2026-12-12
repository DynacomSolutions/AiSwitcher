-- Astra Loop 6, part 2: recovery of the project of historical usage rows from stored evidence (`project-recovery-pg.ts`).
-- Additive only. The recovery pass changes ONLY the `project` column of blank `tr:` rows, never tokens, costs or a non-blank project.
--
-- One state row: the pass version and the day through which the pass has run. A higher version in the code reads every day again.
CREATE TABLE IF NOT EXISTS gateway_usage_project_recovery_state (
  id int PRIMARY KEY CHECK (id = 1),
  version int NOT NULL,
  done_through date,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Aggregate counts by UTC day, provider and category. No session id, folder or label is stored here.
-- Categories that stay blank are replaced each time their days are read again. `recovered` counts rows that the pass really changed
-- and only adds, so a second read of the same days (which finds nothing left to change) never loses or doubles them.
CREATE TABLE IF NOT EXISTS gateway_usage_project_recovery_stats (
  day date NOT NULL,
  provider text NOT NULL,
  category text NOT NULL,
  sessions bigint NOT NULL DEFAULT 0,
  rows bigint NOT NULL DEFAULT 0,
  tokens bigint NOT NULL DEFAULT 0,
  est_cost_usd double precision NOT NULL DEFAULT 0,
  PRIMARY KEY (day, provider, category)
);
