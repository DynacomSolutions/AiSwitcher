-- Version the host-history reconciliation watermark so rolling updates never allow an older
-- console pod to poison gateway_usage_historical_history_state for a newer reconciliation pass.
-- Existing rows (and any rows written by a draining older pod) receive reconcile_version = 1,
-- while the current reconciler requires HISTORICAL_HISTORY_RECONCILE_VERSION (>= 2).
ALTER TABLE gateway_usage_historical_history_state
  ADD COLUMN IF NOT EXISTS reconcile_version integer NOT NULL DEFAULT 1;
