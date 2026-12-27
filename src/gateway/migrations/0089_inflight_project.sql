-- Track the validated project label (org/repo) on live in-flight requests so the dashboard
-- can break down running agents by project immediately, including requests with no completed turn yet.
-- Additive nullable column: safe for zero-downtime rolling upgrades across replicas.
ALTER TABLE gateway_inflight_requests ADD COLUMN IF NOT EXISTS project text;
