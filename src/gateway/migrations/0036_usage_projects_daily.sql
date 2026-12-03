-- The project a request belongs to: `org/repo`, sent by the wrappers in the header X-AIS-Project (src/shared/project-label.ts).
-- Nullable and without a default, so this is a metadata change on the hypertable (as session_key in 0011). No index: reads are bounded by ts.
-- Old rows keep NULL. They are counted under the empty project and shown as "no project reported", never guessed.
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS project text;

-- Daily project rollup, built by the gateway pod from gateway_usage (src/gateway/projects-rollup-pg.ts). Plain tables, same pattern as 0033.
-- One row per zone, day, provider, identity, client and project. client and project are '' when unknown, so the key stays total.
-- The zone is part of the key: a rebuild under a new day zone writes next to the old rows, and the old rows stay served until the new zone is complete.
-- est_cost_usd is the sum of KNOWN costs. Requests with tokens and no price count in unpriced_requests, never as a zero cost.
CREATE TABLE IF NOT EXISTS gateway_usage_projects_daily (
  zone text NOT NULL,
  day date NOT NULL,
  provider text NOT NULL,
  identity text NOT NULL,
  client text NOT NULL DEFAULT '',
  project text NOT NULL DEFAULT '',
  requests bigint NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  est_cost_usd double precision NOT NULL DEFAULT 0,
  unpriced_requests bigint NOT NULL DEFAULT 0,
  last_ts timestamptz,
  PRIMARY KEY (zone, day, provider, identity, client, project)
);

-- One row per zone: the first day not yet rolled up, the first day with a reported project, and whether a full pass reached today.
CREATE TABLE IF NOT EXISTS gateway_usage_projects_state (
  zone text PRIMARY KEY,
  rolled_through date NOT NULL,
  project_data_from date,
  complete boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
