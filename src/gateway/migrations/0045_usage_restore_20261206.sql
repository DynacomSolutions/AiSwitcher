-- The ledger has no row ID. The restore backs up only rows with a unique request key.
CREATE TABLE IF NOT EXISTS gateway_usage_restore_backup_20261206 (
  ts timestamptz NOT NULL,
  provider text NOT NULL,
  app text NOT NULL,
  session_key text NOT NULL,
  input_tokens bigint NOT NULL,
  output_tokens bigint NOT NULL,
  cache_read_tokens bigint NOT NULL,
  cache_write_tokens bigint NOT NULL,
  reasoning_tokens bigint,
  est_cost_usd double precision,
  PRIMARY KEY (ts, provider, app, session_key)
);

CREATE TABLE IF NOT EXISTS gateway_usage_restore_state_20261206 (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  cursor_at timestamptz NOT NULL,
  totals jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS gateway_usage_restore_quarantine_20261206 (
  from_at timestamptz NOT NULL,
  until_at timestamptz NOT NULL CHECK (until_at > from_at),
  error_class text NOT NULL,
  PRIMARY KEY (from_at, until_at)
);
