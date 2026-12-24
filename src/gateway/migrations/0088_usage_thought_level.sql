-- Persist normalized thinking/reasoning effort level on the gateway usage ledger.
-- Additive nullable column: safe for zero-downtime rolling upgrades across replicas.
ALTER TABLE gateway_usage ADD COLUMN IF NOT EXISTS thought_level text;
