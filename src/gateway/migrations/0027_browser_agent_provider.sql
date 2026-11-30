-- Browser agent tokens are per (provider, identity). A row from before this column has no provider: it reads as
-- claude, the provider every such token was minted for (the default fills the existing rows). A replica that still
-- runs the older code inserts no provider, and the default labels that row claude too.
ALTER TABLE browser_agent_tokens ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'claude';

CREATE INDEX IF NOT EXISTS browser_agent_tokens_provider_identity_idx ON browser_agent_tokens (provider, identity);
