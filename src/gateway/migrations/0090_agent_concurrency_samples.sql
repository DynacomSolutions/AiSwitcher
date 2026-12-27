-- Exact live-parity running-agent concurrency snapshots (30 s buckets).
-- Stores total (provider = '') including idle running K8s agent pods + host agents,
-- plus optional per-provider rows. Safe for zero-downtime rolling upgrades.
CREATE TABLE IF NOT EXISTS gateway_agent_concurrency_samples (
  sampled_at timestamptz NOT NULL,
  provider text NOT NULL DEFAULT '',
  running_count integer NOT NULL,
  PRIMARY KEY (sampled_at, provider)
);

CREATE INDEX IF NOT EXISTS idx_gateway_agent_concurrency_samples_provider_ts
  ON gateway_agent_concurrency_samples (provider, sampled_at DESC);
