-- App tokens minted for a paired device (docs/agents/gateway.md, "Device pairing") name the device, so a device revoke and an app
-- rotation can cap them at once. The column is the only marker of a device token: the prefix says nothing about it.
ALTER TABLE gateway_tokens ADD COLUMN IF NOT EXISTS device text;

CREATE INDEX IF NOT EXISTS gateway_tokens_device_idx ON gateway_tokens (device) WHERE device IS NOT NULL;
