-- Daily tool rollup, built by the gateway pod from gateway_usage (src/gateway/tools-rollup-pg.ts). Plain tables, not a continuous aggregate:
-- the rollup expands the distinct tool names of each request, which a continuous aggregate cannot do.
-- One row per day, app, provider, identity, model, kind and name. The key is the primary key, so a re-run of a day replaces its rows.
-- A null model is stored as an empty string, so the key stays total. The day is the day in the zone kept in gateway_usage_tools_state.
-- No index on the hypertable: the rollup reads gateway_usage by ts only (chunk exclusion). These tables are small and have their own keys.
CREATE TABLE IF NOT EXISTS gateway_usage_tools_daily (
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
  PRIMARY KEY (day, app, provider, identity, model, kind, name)
);

-- One row (id 1): the zone the days are cut in, the first day not yet rolled up, and the first day with tool data.
CREATE TABLE IF NOT EXISTS gateway_usage_tools_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  zone text NOT NULL,
  rolled_through date NOT NULL,
  tool_data_from date,
  updated_at timestamptz NOT NULL DEFAULT now()
);
