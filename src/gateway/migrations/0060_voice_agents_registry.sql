-- Extend voice_agents into the shared, portable, Ergon-ready agent registry usable by both /voice and T3 threads.
-- Additive and idempotent: safe whether voice_agents already exists or is created here for the first time.

CREATE TABLE IF NOT EXISTS voice_agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  voice TEXT NOT NULL,
  app TEXT,
  palette_id TEXT NOT NULL DEFAULT 'ember',
  custom_prompt TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  color TEXT,
  t3_environment_id TEXT,
  t3_thread_id TEXT,
  team TEXT,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  text_model TEXT,
  text_provider_instance_id TEXT,
  text_options JSONB NOT NULL DEFAULT '{}'::jsonb,
  toolboxes JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS team TEXT;
ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS text_model TEXT;
ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS text_provider_instance_id TEXT;
ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS text_options JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS toolboxes JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE voice_agents ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS voice_agents_team_idx ON voice_agents (team) WHERE team IS NOT NULL;
