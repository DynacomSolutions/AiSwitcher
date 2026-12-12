//! Typed views of the console API responses.
//!
//! Every field is optional or defaulted on purpose: the console proxies
//! several CLI JSON shapes whose fields have grown over time, and a missing
//! or unexpectedly typed field must degrade to "not shown" instead of
//! failing the whole poll.

use serde::Deserialize;

/// Identity reference embedded in limits/usage/sessions results (the CLI
/// serialises the full Identity object, not just its name).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct IdentityRef {
    #[serde(default)]
    pub name: Option<String>,
    /// Retired identities keep their usage history but are never launched.
    #[serde(default)]
    pub retired: bool,
}

impl IdentityRef {
    pub fn name(&self) -> &str {
        self.name.as_deref().unwrap_or("?")
    }

    /// Display name, marking retired identities.
    pub fn display_name(&self) -> String {
        if self.retired {
            format!("{} (retired)", self.name())
        } else {
            self.name().to_string()
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Status {
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default, rename = "uptimeS", alias = "uptime_s")]
    pub uptime_s: Option<u64>,
    #[serde(default)]
    pub home: Option<String>,
    #[serde(default, rename = "aisHome", alias = "ais_home")]
    pub ais_home: Option<String>,
    #[serde(default)]
    pub tools: Vec<ToolInfo>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ToolInfo {
    #[serde(default, rename = "toolName", alias = "tool_name")]
    pub tool_name: Option<String>,
    #[serde(default, rename = "realBinaryName", alias = "real_binary_name")]
    pub real_binary_name: Option<String>,
    #[serde(default, rename = "registryExists", alias = "registry_exists")]
    pub registry_exists: Option<bool>,
    /// Resolved real binary; the API documents null when not found.
    #[serde(default, rename = "binaryPath", alias = "binary_path")]
    pub binary_path: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Processes {
    /// The running agents of every node, from the gateway session ledger.
    #[serde(default)]
    pub gateway: Option<GatewayAgents>,
}

/// The `gateway` object of `/api/processes`. `total` is null exactly when `error` is set.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct GatewayAgents {
    #[serde(default)]
    pub total: Option<u64>,
    #[serde(default)]
    pub rule: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub groups: Vec<GatewayAgentGroup>,
    /// When the ledger was read.
    #[serde(default, rename = "asOf", alias = "as_of")]
    pub as_of: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct GatewayAgentGroup {
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub sessions: u64,
    #[serde(default)]
    pub identities: Vec<GatewayAgentIdentity>,
    #[serde(default, rename = "lastSeen", alias = "last_seen")]
    pub last_seen: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct GatewayAgentIdentity {
    #[serde(default)]
    pub identity: Option<String>,
    #[serde(default)]
    pub sessions: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct IdentitiesResponse {
    #[serde(default)]
    pub registries: Vec<Registry>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Registry {
    #[serde(default, rename = "toolName", alias = "tool_name")]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub identities: Vec<IdentityEntry>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct IdentityEntry {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default, rename = "configDir", alias = "config_dir")]
    pub config_dir: Option<String>,
    #[serde(default, rename = "configDirExists", alias = "config_dir_exists")]
    pub config_dir_exists: Option<bool>,
    #[serde(default)]
    pub directories: Vec<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub retired: bool,
    /// Mirrors the API field; not rendered yet.
    #[allow(dead_code)]
    #[serde(default, rename = "retiredAt", alias = "retired_at")]
    pub retired_at: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct LimitsResponse {
    #[serde(default)]
    pub results: Vec<LimitResult>,
}

/// Mirrors ToolLimitResult from src/cli/limits/types.ts.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct LimitResult {
    #[serde(default, rename = "toolName", alias = "tool_name", alias = "tool")]
    pub tool_name: Option<String>,
    /// Canonical upstream provider (the provider-first grouping key, already
    /// resolved server-side, e.g. "anthropic", "openai", "opencode-go").
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub identity: IdentityRef,
    #[serde(default)]
    pub windows: Vec<LimitWindow>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default, rename = "capturedAt", alias = "captured_at")]
    pub captured_at: Option<String>,
    #[serde(default)]
    pub overage: Option<OverageInfo>,
    #[serde(default, rename = "manualReset", alias = "manual_reset")]
    pub manual_reset: Option<ManualResetInfo>,
    /// Google AI Ultra: AIS cannot read the quota. Not a failure and not zero.
    #[serde(default, rename = "quotaUnknown", alias = "quota_unknown")]
    pub quota_unknown: Option<bool>,
    /// The monthly allowance from the verified omp report.
    #[serde(default, rename = "geminiUltra")]
    pub gemini_ultra: Option<GeminiUltraUsage>,
    /// Gemini: this login's own gateway traffic (usage, never a quota).
    #[serde(default)]
    pub ledger: Option<LedgerInfo>,
    /// Gemini: holds that stand now. Only the count is shown.
    #[serde(default)]
    pub holds: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiUltraUsage {
    pub remaining_percent: f64,
    pub model_shares: Option<Vec<GeminiUltraModelShare>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GeminiUltraModelShare {
    pub model: String,
    pub percent: f64,
}

impl GeminiUltraUsage {
    pub fn lines(&self, reset: Option<&str>) -> Vec<String> {
        let mut lines = vec![
            format!("{}% monthly remaining (omp)", self.remaining_percent),
            reset.map_or_else(
                || "Reset time unknown".to_string(),
                |time| format!("Resets {time}"),
            ),
        ];
        if let Some(shares) = &self.model_shares {
            lines.push("Share of usage by model".to_string());
            lines.extend(
                shares
                    .iter()
                    .map(|share| format!("{} {}%", share.model, share.percent)),
            );
        } else {
            lines.push("Model usage shares unavailable".to_string());
        }
        lines
    }
}

/// Mirrors LimitLedger from src/cli/limits/types.ts.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct LedgerInfo {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub days: Option<u64>,
    #[serde(default)]
    pub requests: Option<u64>,
    #[serde(default)]
    pub error: Option<String>,
}

impl LedgerInfo {
    /// One honest line: counts only when the ledger was read.
    pub fn text(&self) -> String {
        let span = format!("{}d", self.days.unwrap_or(7));
        match self.status.as_deref() {
            Some("ok") => {
                let n = self.requests.unwrap_or(0);
                format!("{n} gateway request{}, {span}", if n == 1 { "" } else { "s" })
            }
            Some("no-activity") => format!("no gateway use, {span}"),
            _ => "gateway usage not read".to_string(),
        }
    }
}

/// Mirrors ManualResetInfo from src/cli/limits/types.ts: a reset credit the
/// account can spend right now, present only when at least one is available.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ManualResetInfo {
    #[serde(default, rename = "availableCount", alias = "available_count")]
    pub available_count: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct LimitWindow {
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default, rename = "usedPercent", alias = "used_percent")]
    pub used_percent: Option<f64>,
    /// Already human-formatted by each CLI adapter before it reaches us.
    #[serde(default, rename = "resetsAt", alias = "resets_at")]
    pub resets_at: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct OverageInfo {
    #[serde(default)]
    pub active: Option<bool>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default, rename = "spentUsd", alias = "spent_usd")]
    pub spent_usd: Option<f64>,
    #[serde(default, rename = "limitUsd", alias = "limit_usd")]
    pub limit_usd: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UsageResponse {
    #[serde(default)]
    pub results: Vec<UsageResult>,
    /// Server has no value yet (first scan still running); not an error.
    #[serde(default)]
    pub pending: bool,
}

/// Mirrors UsageResult from src/cli/usage/run.ts after usageResultsForJson().
#[derive(Debug, Clone, Default, Deserialize)]
pub struct UsageResult {
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub identity: IdentityRef,
    #[serde(default)]
    pub report: Option<TokscaleReport>,
    #[serde(default)]
    pub error: Option<String>,
    /// Provider-reported real billed spend (see OverageInfo), distinct from
    /// the report's token-estimate cost.
    #[serde(default, rename = "extraCost", alias = "extra_cost")]
    pub extra_cost: Option<OverageInfo>,
    /// AWS Bedrock only: REAL AWS-reported spend (Cost Explorer month-to-date
    /// plus the enforced budget's limit), separate from the token estimate in
    /// `report.totalCost`. Maps into the same REAL $ column as extra_cost.
    #[serde(default, rename = "realCost", alias = "real_cost")]
    pub real_cost: Option<RealCostInfo>,
    #[serde(default, rename = "dateSpan", alias = "date_span")]
    pub date_span: Option<DateSpan>,
    /// Server has no value yet (first scan still running); not an error.
    #[serde(default)]
    pub pending: bool,
}

/// Mirrors RealCostInfo from src/cli/usage/aws-bedrock-usage.ts: every
/// dollar comes from AWS's own billing plane, never an estimate. Only the
/// fields this view reads are typed; the payload's windowUsd/budgetActualUsd
/// and any future additions pass through serde untouched.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct RealCostInfo {
    #[serde(default, rename = "monthToDateUsd", alias = "month_to_date_usd")]
    pub month_to_date_usd: Option<f64>,
    #[serde(default, rename = "budgetLimitUsd", alias = "budget_limit_usd")]
    pub budget_limit_usd: Option<f64>,
    #[serde(default)]
    pub note: Option<String>,
}

/// Totals only: tokscale's per-model entries are not rendered by this view.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TokscaleReport {
    #[serde(default, rename = "totalInput", alias = "total_input")]
    pub total_input: Option<f64>,
    #[serde(default, rename = "totalOutput", alias = "total_output")]
    pub total_output: Option<f64>,
    #[serde(default, rename = "totalCacheRead", alias = "total_cache_read")]
    pub total_cache_read: Option<f64>,
    #[serde(default, rename = "totalCacheWrite", alias = "total_cache_write")]
    pub total_cache_write: Option<f64>,
    #[serde(default, rename = "totalCost", alias = "total_cost")]
    pub total_cost: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct DateSpan {
    #[serde(default, rename = "firstMs", alias = "first_ms")]
    pub first_ms: Option<i64>,
    #[serde(default, rename = "lastMs", alias = "last_ms")]
    pub last_ms: Option<i64>,
}

/* Breakdown (per tool call, from GET /api/usage/breakdown/series) */

/// Mirrors BreakdownSeriesResponse from src/cli/usage/breakdown-series.ts.
/// Only the fields the Breakdown tab reads are typed. Every figure is an
/// ESTIMATE (the server sets `estimate` and a `label`).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct BreakdownSeries {
    /// `gateway-ledger` or `transcripts`.
    #[serde(default)]
    pub source: Option<String>,
    /// Ledger source only: first day with tool data; earlier days count
    /// under the conversation kind only.
    #[serde(default, rename = "toolDataFrom")]
    pub tool_data_from: Option<String>,
    #[serde(default)]
    pub zone: Option<String>,
    #[serde(default)]
    pub range: SeriesRange,
    #[serde(default)]
    pub identities: Vec<SeriesIdentity>,
    #[serde(default)]
    pub kinds: Vec<String>,
    #[serde(default)]
    pub names: Vec<String>,
    #[serde(default)]
    pub columns: SeriesColumns,
    /// False while any identity is not `ready` (or the ledger rollup lags).
    #[serde(default)]
    pub complete: bool,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SeriesRange {
    #[serde(default)]
    pub from: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SeriesIdentity {
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub identity: Option<String>,
    /// `identity` or `pool`.
    #[serde(default)]
    pub kind: Option<String>,
    /// `ready`, `stale`, `building` or `missing`.
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default, rename = "filesRead")]
    pub files_read: Option<u64>,
    #[serde(default)]
    pub retired: bool,
    #[serde(default, rename = "filesBehind")]
    pub files_behind: Option<u64>,
    #[serde(default, rename = "unpricedModels")]
    pub unpriced_models: Vec<String>,
}

/// Columnar rows: row `i` is element `i` of every array. `identity` and
/// `name` hold indexes into `identities` and `names` (requested with
/// `group=identity,name`); `day` is not read, the tab sums over all days.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SeriesColumns {
    #[serde(default)]
    pub kind: Vec<i64>,
    #[serde(default)]
    pub identity: Vec<i64>,
    #[serde(default)]
    pub name: Vec<i64>,
    #[serde(default)]
    pub calls: Vec<f64>,
    #[serde(default)]
    pub input: Vec<f64>,
    #[serde(default)]
    pub output: Vec<f64>,
    #[serde(default, rename = "costUsd")]
    pub cost_usd: Vec<f64>,
}

/// One summed (kind, name) row of one identity over the requested window.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BreakdownCategory {
    pub kind: Option<String>,
    pub name: Option<String>,
    pub call_count: f64,
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub est_cost_usd: f64,
}

impl BreakdownSeries {
    /// True while a rollup is still being built (the collector has not
    /// finished): the poller asks again soon instead of waiting a minute.
    pub fn is_building(&self) -> bool {
        self.identities
            .iter()
            .any(|i| i.state.as_deref() == Some("building"))
    }

    /// Sums the rows of one identity (index into `identities`) by kind and
    /// name, most expensive first. Out-of-range indexes are skipped, never
    /// panicked on.
    pub fn categories_for(&self, identity_index: usize) -> Vec<BreakdownCategory> {
        let c = &self.columns;
        let mut out: Vec<BreakdownCategory> = Vec::new();
        for row in 0..c.kind.len() {
            let owner = c.identity.get(row).copied().unwrap_or(-1);
            if usize::try_from(owner).ok() != Some(identity_index) {
                continue;
            }
            let kind = usize::try_from(c.kind[row])
                .ok()
                .and_then(|i| self.kinds.get(i))
                .cloned();
            let name = c
                .name
                .get(row)
                .and_then(|i| usize::try_from(*i).ok())
                .and_then(|i| self.names.get(i))
                .cloned();
            let at = |v: &Vec<f64>| v.get(row).copied().unwrap_or(0.0);
            let slot = match out.iter_mut().find(|x| x.kind == kind && x.name == name) {
                Some(slot) => slot,
                None => {
                    out.push(BreakdownCategory {
                        kind,
                        name,
                        ..Default::default()
                    });
                    out.last_mut().expect("just pushed")
                }
            };
            slot.call_count += at(&c.calls);
            slot.input_tokens += at(&c.input);
            slot.output_tokens += at(&c.output);
            slot.est_cost_usd += at(&c.cost_usd);
        }
        out.sort_by(|a, b| b.est_cost_usd.total_cmp(&a.est_cost_usd));
        out
    }
}

/* Sessions (from GET /api/sessions/tree) */

/// Mirrors the tree answer of src/cli/sessions/types.ts.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SessionTreeResponse {
    #[serde(default)]
    pub tools: Vec<SessionTreeSlice>,
    /// Set by a cluster console, whose tree comes from the transcript archive.
    /// `Some(false)` means the archive has no data to show: the answer is not
    /// "no sessions", and `reason` says why.
    #[serde(default)]
    pub available: Option<bool>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// One (tool, identity) slice. `error` is a partial read failure. A tool with
/// no tree reader (`unavailable` on the wire) has no nodes and renders nothing.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SessionTreeSlice {
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub identity: Option<String>,
    #[serde(default)]
    pub nodes: Vec<SessionNode>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SessionNode {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default, rename = "parentId")]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, rename = "updatedAt")]
    pub updated_at: Option<String>,
    #[serde(default, rename = "inProgress")]
    pub in_progress: bool,
    #[serde(default)]
    pub depth: u32,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AuthResponse {
    #[serde(default)]
    pub entries: Vec<AuthEntry>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AuthEntry {
    #[serde(default, rename = "toolName", alias = "tool_name")]
    pub tool_name: Option<String>,
    /// Plain identity name on this endpoint, per docs/API.md.
    #[serde(default)]
    pub identity: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub fixable: Vec<String>,
}

/* Spend guard (breach marker source) */

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SpendGuardResponse {
    #[serde(default)]
    pub accounts: Vec<SpendGuardAccount>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SpendGuardAccount {
    #[serde(default)]
    pub breached: Option<bool>,
    #[serde(default)]
    pub identities: Vec<String>,
}

#[cfg(test)]
mod retired_tests {
    use super::*;

    #[test]
    fn retired_flags_deserialise_and_default_to_active() {
        let entry: IdentityEntry = serde_json::from_str(
            r#"{"name":"a","retired":true,"retiredAt":"2026-10-01T00:00:00.000Z"}"#,
        )
        .unwrap();
        assert!(entry.retired);
        let active: IdentityEntry = serde_json::from_str(r#"{"name":"b"}"#).unwrap();
        assert!(!active.retired);
        let usage: IdentityRef = serde_json::from_str(r#"{"name":"c","retired":true}"#).unwrap();
        assert_eq!(usage.display_name(), "c (retired)");
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct LocalModelsResponse {
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub runner: Option<String>,
    #[serde(default)]
    pub models: Vec<LocalModelEntry>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct LocalModelEntry {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub path: String,
    #[serde(default, rename = "sizeBytes")]
    pub size_bytes: u64,
}

#[cfg(test)]
mod gateway_agents_tests {
    use super::*;

    #[test]
    fn gateway_count_and_error_deserialise() {
        let ok: Processes = serde_json::from_str(
            r#"{"gateway":{"total":2,"rule":"gateway sessions active in the last 10 min","truncated":false,"error":null,"asOf":"2026-11-30T00:00:00.000Z","groups":[{"app":"a","provider":"claude","sessions":2,"identities":[{"identity":"x","sessions":2}],"lastSeen":"2026-11-30T00:00:00.000Z"}]}}"#,
        )
        .unwrap();
        let gateway = ok.gateway.unwrap();
        assert_eq!(gateway.total, Some(2));
        assert_eq!(gateway.groups[0].identities[0].sessions, 2);
        let failed: Processes =
            serde_json::from_str(r#"{"gateway":{"total":null,"error":"admin unreachable"}}"#)
                .unwrap();
        let gateway = failed.gateway.unwrap();
        assert_eq!(gateway.total, None);
        assert_eq!(gateway.error.as_deref(), Some("admin unreachable"));
        assert_eq!(gateway.as_of, None);
        let old: Processes = serde_json::from_str(r#"{}"#).unwrap();
        assert!(old.gateway.is_none());
    }
}
