-- Device pairing (docs/agents/gateway.md, "Device pairing"). A device holds one token of its own, stored only as a hash.
-- With it the device asks for 24 hour app tokens of the apps listed in `apps`. A revoked device gets no new app token.
CREATE TABLE IF NOT EXISTS device_bindings (
  name text PRIMARY KEY,
  label text NOT NULL,
  token_prefix text NOT NULL,
  token_hash text NOT NULL,
  apps jsonb NOT NULL DEFAULT '[]'::jsonb,
  state text NOT NULL CHECK (state IN ('active', 'revoked')),
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS device_bindings_prefix_idx ON device_bindings (token_prefix);

-- One remote pairing session. `sealed` is the grant encrypted to the device key; it holds no plain token.
-- Rows live five minutes and are claimed once (a claim deletes the row).
CREATE TABLE IF NOT EXISTS device_pairings (
  id text PRIMARY KEY,
  label text NOT NULL,
  device_pub text NOT NULL,
  nonce text NOT NULL,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  poll_secret_hash text NOT NULL,
  approved_binding text,
  sealed text
);
