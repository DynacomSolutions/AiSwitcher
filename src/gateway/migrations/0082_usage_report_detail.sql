-- Keep old readers compatible during a rolling upgrade. Existing aggregates
-- have no model or app detail until the gateway rebuilds their day.
ALTER TABLE gateway_usage_projects_daily
  ADD COLUMN IF NOT EXISTS model text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS app text NOT NULL DEFAULT '';
ALTER TABLE gateway_usage_projects_daily DROP CONSTRAINT IF EXISTS gateway_usage_projects_daily_pkey;
ALTER TABLE gateway_usage_projects_daily ADD PRIMARY KEY (zone, day, provider, identity, client, project, model, app);

-- A refresh replaces a chunk atomically. Compare its final contents at commit
-- so an unchanged daily row does not produce a new copy on every leader tick.
CREATE TABLE IF NOT EXISTS gateway_usage_projects_history (
  revision bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  replaced_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  prior_row jsonb NOT NULL
);
CREATE OR REPLACE FUNCTION retain_daily_project_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM gateway_usage_projects_daily d
    WHERE (d.zone,d.day,d.provider,d.identity,d.client,d.project,d.model,d.app) =
          (OLD.zone,OLD.day,OLD.provider,OLD.identity,OLD.client,OLD.project,OLD.model,OLD.app)
      AND d IS NOT DISTINCT FROM OLD
  ) THEN
    INSERT INTO gateway_usage_projects_history(prior_row) VALUES (to_jsonb(OLD));
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS retain_daily_project_version ON gateway_usage_projects_daily;
CREATE CONSTRAINT TRIGGER retain_daily_project_version AFTER DELETE OR UPDATE ON gateway_usage_projects_daily
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION retain_daily_project_version();

-- Rebuild the daily project labels with account-scoped and event-scoped evidence.
-- Keep existing report rows readable until the rollup replaces them.
UPDATE gateway_usage_projects_state s
SET rolled_through = LEAST(
      s.rolled_through,
      COALESCE((SELECT (min(ts) AT TIME ZONE s.zone)::date FROM gateway_usage), s.rolled_through)
    ),
    project_data_from = NULL,
    complete = false;
