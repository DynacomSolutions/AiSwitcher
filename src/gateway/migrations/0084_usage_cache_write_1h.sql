-- Persist Anthropic 1-hour ephemeral cache write token counts on the gateway usage ledger.
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS cache_write_1h_tokens BIGINT NOT NULL DEFAULT 0;
