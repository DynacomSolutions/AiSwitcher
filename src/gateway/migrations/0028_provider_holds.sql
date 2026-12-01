-- Provider holds shared by every gateway replica: a member (and model scope) that the provider refused is not asked again by any replica.
-- `key` is the opaque key of the proxy's hold map. The row holds no token, body or message text.
-- until_at uses the database clock, so replica clock skew does not matter. A replica that cannot reach this table keeps its own hold.
CREATE TABLE IF NOT EXISTS provider_holds (
  provider text NOT NULL,
  key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('quota', 'rate')),
  reason text NOT NULL,
  family text,
  until_at timestamptz NOT NULL,
  PRIMARY KEY (provider, key)
);
