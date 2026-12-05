-- Reasoning tokens are part of output_tokens. Older rows keep NULL.
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS reasoning_tokens bigint;
