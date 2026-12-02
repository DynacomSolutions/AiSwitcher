-- Daily tool rollup, built by the gateway pod from gateway_usage (src/gateway/tools-rollup-pg.ts). Plain tables, not a continuous aggregate:
-- the rollup expands the distinct tool names of each request, which a continuous aggregate cannot do.
-- One row per zone, day, app, provider, identity, model, kind and name. The zone is part of the key, so a rebuild under a new
-- day zone writes next to the old rows and the old rows stay served until the new zone is complete (no empty history).
-- The key is the primary key, so a re-run of a day replaces its rows. A null model is stored as an empty string, so the key stays total.
-- No index on the hypertable: the rollup reads gateway_usage by ts only (chunk exclusion). These tables are small and have their own keys.
CREATE TABLE IF NOT EXISTS gateway_usage_tools_daily (
  zone text NOT NULL,
  day date NOT NULL,
  app text NOT NULL,
  provider text NOT NULL,
  identity text NOT NULL,
  model text NOT NULL DEFAULT '',
  kind text NOT NULL,
  name text NOT NULL DEFAULT '',
  requests bigint NOT NULL DEFAULT 0,
  tool_calls bigint NOT NULL DEFAULT 0,
  tool_errors bigint NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cache_write_tokens bigint NOT NULL DEFAULT 0,
  est_cost_usd double precision NOT NULL DEFAULT 0,
  PRIMARY KEY (zone, day, app, provider, identity, model, kind, name)
);

-- One row per zone: the first day not yet rolled up, the first day with tool data, and whether a full pass reached today.
CREATE TABLE IF NOT EXISTS gateway_usage_tools_state (
  zone text PRIMARY KEY,
  rolled_through date NOT NULL,
  tool_data_from date,
  complete boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
