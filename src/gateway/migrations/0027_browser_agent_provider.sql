-- Browser agent tokens are per (provider, identity). A token from before this column has no provider: the old CLI minted one
-- token for the identity and wrote it into the folders of every provider, so no single provider is right for it. The column
-- stays NULL for those rows (no default), and the code gives a NULL token its old reach: it serves only bindings with no
-- provider, and its pool check reads all registries. A replica that still runs the older code inserts NULL too, with the same
-- meaning. The new code always names the provider.
ALTER TABLE browser_agent_tokens ADD COLUMN IF NOT EXISTS provider text;

CREATE INDEX IF NOT EXISTS browser_agent_tokens_provider_identity_idx ON browser_agent_tokens (provider, identity);
