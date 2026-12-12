//! Compact overview panel for `ais herdr`: every identity's estimated cost,
//! limit windows and next reset, laid out responsively for a narrow side
//! panel. Rendered two ways from one implementation:
//! - `aistui --overview`: the standalone single-screen variant (its own
//!   event loop in run()),
//! - `aistui herdr`: the same draw_in() into the wrapper's right region,
//!   driven by the wrapper's event loop (see herdr.rs).
//!
//! Deliberately separate from app.rs's tabbed dashboard: this screen owns a
//! smaller polling set (limits, usage, spend guard) and a
//! layout whose only input is the panel's current size. Everything that
//! shapes the screen is pure and unit-tested below.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use crossterm::event::{Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::DefaultTerminal;
use ratatui::Frame;
use ratatui::layout::{Alignment, Constraint, Layout, Rect};
use ratatui::style::{Style, Stylize};
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::{Block, BorderType, Paragraph};
use tokio::sync::{Notify, mpsc};

use crate::api::{ApiError, ConsoleClient};
use crate::app::FetchState;
use crate::config::Settings;
use crate::models;
use crate::ui::widgets;

/* ------------------------- wrapper environment contract -------------------- */

/// Presentation overrides the `ais herdr` wrapper passes through the
/// environment. All optional; the bare `aistui --overview` default is a
/// local console.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OverviewEnv {
    /// Dim note line under the header: an honest degradation notice from
    /// the wrapper (e.g. the remote has no reachable ais console).
    pub note: Option<String>,
    /// Short label shown at the header's right (e.g. "remote:box").
    pub label: Option<String>,
    /// True when drawn INSIDE the `aistui herdr` wrapper (its key hints
    /// differ: q only quits while the panel has focus). Never from env;
    /// the wrapper sets it after from_env().
    pub embedded: bool,
}

impl OverviewEnv {
    pub fn from_env() -> Self {
        let note = std::env::var("AIS_OVERVIEW_NOTE")
            .ok()
            .filter(|v| !v.trim().is_empty());
        let label = std::env::var("AIS_OVERVIEW_LABEL")
            .ok()
            .filter(|v| !v.trim().is_empty());
        Self {
            note,
            label,
            embedded: false,
        }
    }
}

/* --------------------------------- polling --------------------------------- */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Endpoint {
    Limits,
    Usage,
    Spend,
}

impl Endpoint {
    const fn interval(self) -> Duration {
        match self {
            Self::Spend => Duration::from_secs(60),
            // The console itself caches both scans for 45s (docs/API.md).
            Self::Limits | Self::Usage => Duration::from_secs(60),
        }
    }

    /// Whole-request ceilings that outlast the console's server-side scan
    /// budgets (45s limits, 60s usage) so a cold-cache poll is waited out.
    const fn timeout(self) -> Duration {
        match self {
            Self::Limits => Duration::from_secs(50),
            Self::Usage => Duration::from_secs(crate::app::USAGE_SCAN_CEILING_SECS),
            _ => Duration::from_secs(20),
        }
    }

    const fn path(self) -> &'static str {
        match self {
            Self::Limits => "/api/limits",
            Self::Usage => "/api/usage",
            Self::Spend => "/api/spend-guard",
        }
    }
}

/// One poll result; pub because the herdr wrapper drives an embedded panel
/// through the same channel (spawn_poller).
#[derive(Debug)]
pub enum OverviewMsg {
    Limits(Result<models::LimitsResponse, ApiError>),
    Usage(Result<models::UsageResponse, ApiError>),
    Spend(Result<models::SpendGuardResponse, ApiError>),
}

async fn fetch_loop(
    client: Arc<ConsoleClient>,
    endpoint: Endpoint,
    tx: mpsc::UnboundedSender<OverviewMsg>,
    notify: Arc<Notify>,
) {
    let mut ticker = tokio::time::interval(endpoint.interval());
    loop {
        tokio::select! {
            _ = ticker.tick() => {}
            _ = notify.notified() => {}
        }
        let msg = match endpoint {
            Endpoint::Limits => {
                OverviewMsg::Limits(client.get_json(endpoint.path(), endpoint.timeout()).await)
            }
            Endpoint::Usage => {
                OverviewMsg::Usage(client.get_json(endpoint.path(), endpoint.timeout()).await)
            }
            Endpoint::Spend => {
                OverviewMsg::Spend(client.get_json(endpoint.path(), endpoint.timeout()).await)
            }
        };
        if tx.send(msg).is_err() {
            return; // main loop gone: nothing left to feed
        }
    }
}

/// Polling handles for an overview that is driven by someone else's event
/// loop (the `aistui herdr` wrapper's embedded panel). The standalone
/// `aistui --overview` wires the same loops through run().
pub struct OverviewPoller {
    pub msgs: mpsc::UnboundedReceiver<OverviewMsg>,
    notifies: Vec<Arc<Notify>>,
}

impl OverviewPoller {
    /// Force every endpoint to poll again (the panel's `r` key).
    pub fn refresh_all(&self) {
        for notify in &self.notifies {
            notify.notify_one();
        }
    }
}

pub fn spawn_poller(client: Arc<ConsoleClient>) -> OverviewPoller {
    let endpoints = endpoints_for();
    let (msg_tx, msg_rx) = mpsc::unbounded_channel::<OverviewMsg>();
    let notifies: Vec<Arc<Notify>> = endpoints.iter().map(|_| Arc::new(Notify::new())).collect();
    for (index, endpoint) in endpoints.iter().enumerate() {
        tokio::spawn(fetch_loop(
            Arc::clone(&client),
            *endpoint,
            msg_tx.clone(),
            Arc::clone(&notifies[index]),
        ));
    }
    OverviewPoller {
        msgs: msg_rx,
        notifies,
    }
}

/* ------------------------------ pure data model ---------------------------- */

/// One identity's merged overview row.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct IdentityOverview {
    pub name: String,
    /// Tokscale token-estimate cost summed across every provider reporting
    /// for this identity (never real spend).
    pub est_cost: Option<f64>,
    pub session: Option<f64>,
    pub week: Option<f64>,
    pub month: Option<f64>,
    /// The worst window's own reset text, pre-formatted by the adapters.
    pub reset: Option<String>,
    /// A spend-guard breach covers this identity's AWS account.
    pub breach: bool,
    /// A login whose quota AIS cannot read (Google AI Ultra): one honest line in place of "no window data", with the gateway usage.
    pub quota_note: Option<String>,
    pub ultra_details: Vec<String>,
}

impl IdentityOverview {
    /// The single worst window across the merged categories as
    /// (letter, percent); drives the compact and pure-bar layouts.
    pub fn worst_window(&self) -> Option<(char, f64)> {
        let mut best: Option<(char, f64)> = None;
        for (letter, value) in [('s', self.session), ('w', self.week), ('m', self.month)] {
            if let Some(value) = value
                && best.is_none_or(|(_, best_value)| value > best_value)
            {
                best = Some((letter, value));
            }
        }
        best
    }
}

/// Identities covered by a spend-guard breach (union over breached accounts).
pub fn breached_identities(response: &models::SpendGuardResponse) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for account in &response.accounts {
        if account.breached == Some(true) {
            out.extend(account.identities.iter().cloned());
        }
    }
    out
}

/// Build the overview rows from whichever payloads have arrived. Ordering
/// is alphabetical by identity so a refresh never reshuffles rows the user
/// is reading. Either endpoint may be empty or absent (still loading):
/// rows degrade to what is actually known.
pub fn build_rows(
    limits: &models::LimitsResponse,
    usage: &models::UsageResponse,
    breached: &BTreeSet<String>,
) -> Vec<IdentityOverview> {
    let mut names: BTreeSet<String> = BTreeSet::new();
    let mut limit_rows: BTreeMap<&str, Vec<&models::LimitResult>> = BTreeMap::new();
    for result in &limits.results {
        names.insert(result.identity.name().to_string());
        limit_rows
            .entry(result.identity.name())
            .or_default()
            .push(result);
    }
    let mut costs: BTreeMap<&str, f64> = BTreeMap::new();
    for result in &usage.results {
        names.insert(result.identity.name().to_string());
        if let Some(cost) = result.report.as_ref().and_then(|report| report.total_cost) {
            *costs.entry(result.identity.name()).or_default() += cost;
        }
    }

    names
        .into_iter()
        .map(|name| {
            let results = limit_rows.get(name.as_str()).cloned().unwrap_or_default();
            let (session, week, month, reset) = merge_windows(&results);
            IdentityOverview {
                breach: breached.contains(&name),
                quota_note: quota_note(&results),
                ultra_details: results
                    .iter()
                    .find_map(|r| {
                        let usage = r.gemini_ultra.as_ref()?;
                        let reset = r
                            .windows
                            .first()
                            .and_then(|window| window.resets_at.as_deref());
                        Some(usage.lines(reset))
                    })
                    .unwrap_or_default(),
                est_cost: costs.get(name.as_str()).copied(),
                name,
                session,
                week,
                month,
                reset,
            }
        })
        .collect()
}

/// "quota unknown, N gateway requests, 7d" for a login whose quota AIS cannot read and that has no window; none otherwise.
fn quota_note(results: &[&models::LimitResult]) -> Option<String> {
    let unknown = results
        .iter()
        .find(|r| r.quota_unknown == Some(true) && r.windows.is_empty())?;
    Some(match &unknown.ledger {
        Some(ledger) => format!("quota unknown, {}", ledger.text()),
        None => "quota unknown".to_string(),
    })
}

/// Worst (max) window percent per category across every provider reporting
/// for one identity, plus the reset text of the single worst window. This
/// keeps the window that would
/// block the session, not a friendly average.
fn merge_windows(
    results: &[&models::LimitResult],
) -> (Option<f64>, Option<f64>, Option<f64>, Option<String>) {
    let mut session: Option<f64> = None;
    let mut week: Option<f64> = None;
    let mut month: Option<f64> = None;
    let mut worst: Option<(f64, String)> = None;
    for result in results {
        for window in &result.windows {
            let Some(pct) = window.used_percent else {
                continue;
            };
            for (category, slot) in [
                ("session", &mut session),
                ("week", &mut week),
                ("month", &mut month),
            ] {
                if window.label.as_deref() == Some(category)
                    && slot.is_none_or(|current| pct > current)
                {
                    *slot = Some(pct);
                }
            }
            if worst.as_ref().is_none_or(|(worst_pct, _)| pct > *worst_pct) {
                worst = Some((pct, window.resets_at.clone().unwrap_or_default()));
            }
        }
    }
    let reset = worst.and_then(|(_, text)| (!text.is_empty()).then_some(text));
    (session, week, month, reset)
}

/* -------------------------------- rendering -------------------------------- */

/// Layout breakpoint for a given panel width in terminal cells. The
/// nominal wrapper panel is 38-44 columns (full mode); below 30 labels
/// shrink to single letters, below 22 the layout degrades to one bar per
/// identity with no labels at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Name + cost line, labelled session/week(/month) bars, reset text.
    Full,
    /// Name + cost line plus one worst-window bar with a single-letter
    /// label.
    Compact,
    /// One bar per identity: marker, worst window, percent. No text labels.
    Bars,
}

pub fn mode_for_width(width: usize) -> Mode {
    if width >= 30 {
        Mode::Full
    } else if width >= 22 {
        Mode::Compact
    } else {
        Mode::Bars
    }
}

/// Compact USD for a narrow panel: 3800 -> "$3.8k", 4_000_000 -> "$4M",
/// 12.34 -> "$12.34".
pub fn compact_money(value: f64) -> String {
    let abs = value.abs();
    if abs >= 1.0e6 {
        return trim_tenth(format!("${:.1}M", value / 1.0e6));
    }
    if abs >= 1.0e3 {
        return trim_tenth(format!("${:.1}k", value / 1.0e3));
    }
    format!("${value:.2}")
}

fn trim_tenth(formatted: String) -> String {
    // "$4.0k" -> "$4k": only an exact ".0" tenth is trimmed.
    if let Some(stripped) = formatted.strip_suffix(".0k") {
        return format!("{stripped}k");
    }
    if let Some(stripped) = formatted.strip_suffix(".0M") {
        return format!("{stripped}M");
    }
    formatted
}

/// The lines for one identity at the given width. Always fits within
/// `width` cells; the split into 1 or 2 lines follows the mode.
pub fn identity_lines(row: &IdentityOverview, mode: Mode, width: usize) -> Vec<Line<'static>> {
    let mut lines = match mode {
        Mode::Full => full_lines(row, width),
        Mode::Compact => compact_lines(row, width),
        Mode::Bars => vec![bars_line(row, width)],
    };
    if mode != Mode::Bars {
        let available = width.saturating_sub(2).max(1);
        for detail in &row.ultra_details {
            let mut line = String::new();
            for word in detail.split_whitespace() {
                if !line.is_empty() && line.len() + word.len() + 1 > available {
                    lines.push(Line::from(format!("  {line}")).dark_gray());
                    line.clear();
                }
                if !line.is_empty() {
                    line.push(' ');
                }
                line.push_str(&widgets::ellipsize(word, available));
            }
            lines.push(Line::from(format!("  {line}")).dark_gray());
        }
    }
    lines
}

fn name_style(row: &IdentityOverview) -> Style {
    if row.breach {
        Style::new().red().bold()
    } else {
        Style::new().bold()
    }
}

fn cost_text(row: &IdentityOverview) -> String {
    row.est_cost
        .map(compact_money)
        .unwrap_or_else(|| "-".to_string())
}

fn full_lines(row: &IdentityOverview, width: usize) -> Vec<Line<'static>> {
    let cost = cost_text(row);
    let name_budget = width.saturating_sub(cost.chars().count() + 2).max(4);
    let mut head = vec![
        Span::from(widgets::ellipsize(&row.name, name_budget)).style(name_style(row)),
    ];
    if row.breach {
        head.push(Span::from(" ⚠").red().bold());
    }
    // The reserved extra cell keeps the cost from gluing onto the name or
    // the breach marker when the panel leaves no padding.
    let pad =
        width.saturating_sub(head.iter().map(span_width).sum::<usize>() + cost.chars().count() + 1);
    head.push(Span::from(" ".repeat(pad)));
    head.push(Span::from(format!(" {cost}")).dark_gray());

    let categories: Vec<(char, f64)> = [('s', row.session), ('w', row.week), ('m', row.month)]
        .into_iter()
        .filter_map(|(letter, value)| value.map(|value| (letter, value)))
        .collect();
    let mut line2: Vec<Span<'static>> = Vec::new();
    if categories.is_empty() {
        line2.push(Span::from(format!("  {}", no_window_text(row, width))).dark_gray());
    } else {
        // Each group costs letter(1) + space(1) + bar + space(1) + pct(5);
        // groups are separated by two spaces, indented by two. The budget
        // reserves the indent and all gaps, so the row always fits. When
        // three groups cannot fit with a usable (>=4 cell) bar each, the
        // lowest-priority categories (month, then week) drop: session and
        // week are the windows that usually block.
        let mut groups = categories;
        while groups.len() > 2 {
            let budget = width.saturating_sub(4 + 2 * (groups.len() - 1));
            if budget / groups.len() >= 12 {
                break;
            }
            groups.pop();
        }
        let count = groups.len();
        let budget = width.saturating_sub(4 + 2 * count.saturating_sub(1));
        let bar_width = (budget / count).saturating_sub(8).clamp(4, 16);
        line2.push(Span::from("  "));
        for (index, (letter, pct)) in groups.iter().enumerate() {
            if index > 0 {
                line2.push(Span::from("  "));
            }
            let color = widgets::pct_color(*pct);
            line2.push(Span::from(format!("{letter} ")).dark_gray());
            line2.push(Span::from(widgets::gauge(*pct, bar_width)).fg(color));
            line2.push(Span::from(format!(" {pct:>3.0}%")).fg(color));
        }
        let used: usize = line2.iter().map(span_width).sum();
        if let Some(reset) = &row.reset {
            let remaining = width.saturating_sub(used + 3);
            if remaining >= 3 {
                let text = widgets::ellipsize(reset, remaining.min(24));
                line2.push(Span::from(format!(" · {text}")).dark_gray());
            }
        }
        // Trim any overshoot defensively (clamped bar minimums at the
        // smallest full-mode widths).
        let mut used: usize = line2.iter().map(span_width).sum();
        while used > width && line2.len() > 1 {
            let removed = line2.pop().map(|span| span_width(&span)).unwrap_or(0);
            used = used.saturating_sub(removed);
        }
    }
    vec![Line::from(head), Line::from(line2)]
}

/// The no-window line: the quota-unknown note when the login has one, else the plain words.
fn no_window_text(row: &IdentityOverview, width: usize) -> String {
    match &row.quota_note {
        Some(note) => widgets::ellipsize(note, width.saturating_sub(2).max(4)),
        None => "no window data".to_string(),
    }
}

fn compact_lines(row: &IdentityOverview, width: usize) -> Vec<Line<'static>> {
    let cost = cost_text(row);
    let name_budget = width.saturating_sub(cost.chars().count() + 2).max(4);
    let mut head = vec![
        Span::from(widgets::ellipsize(&row.name, name_budget)).style(name_style(row)),
    ];
    if row.breach {
        head.push(Span::from(" ⚠").red().bold());
    }
    // The reserved extra cell keeps the cost from gluing onto the name or
    // the breach marker when the panel leaves no padding.
    let pad =
        width.saturating_sub(head.iter().map(span_width).sum::<usize>() + cost.chars().count() + 1);
    head.push(Span::from(" ".repeat(pad)));
    head.push(Span::from(format!(" {cost}")).dark_gray());

    let mut line2: Vec<Span<'static>> = match row.worst_window() {
        Some((letter, pct)) => {
            // letter(1) + space(1) + bar + space(1) + pct(5), indented 2.
            let bar_width = width.saturating_sub(10).clamp(4, 24);
            let color = widgets::pct_color(pct);
            vec![
                Span::from("  "),
                Span::from(format!("{letter} ")).dark_gray(),
                Span::from(widgets::gauge(pct, bar_width)).fg(color),
                Span::from(format!(" {pct:>3.0}%")).fg(color),
            ]
        }
        None => vec![Span::from(format!("  {}", no_window_text(row, width))).dark_gray()],
    };
    // Trim any overshoot defensively (rounding at very small widths).
    let mut used: usize = line2.iter().map(span_width).sum();
    while used > width && line2.len() > 1 {
        let removed = line2.pop().map(|span| span_width(&span)).unwrap_or(0);
        used = used.saturating_sub(removed);
    }
    vec![Line::from(head), Line::from(line2)]
}

fn bars_line(row: &IdentityOverview, width: usize) -> Line<'static> {
    // Pure-bar mode: worst bar + percent, no text labels.
    let bar_width = width.saturating_sub(5).clamp(2, 40);
    let mut spans: Vec<Span<'static>> = Vec::new();
    match row.worst_window() {
        Some((_, pct)) => {
            let color = widgets::pct_color(pct);
            spans.push(Span::from(widgets::gauge(pct, bar_width)).fg(color));
            spans.push(Span::from(format!(" {pct:>3.0}%")).fg(color));
        }
        None => spans.push(
            Span::from(if row.quota_note.is_some() { "quota ?" } else { "no data" }).dark_gray(),
        ),
    }
    Line::from(spans)
}

fn span_width(span: &Span<'_>) -> usize {
    span.content.chars().count()
}

fn overview_body(app: &OverviewApp, width: usize) -> Vec<Line<'static>> {
    let mode = mode_for_width(width);
    match (&app.limits.data, &app.usage.data) {
        (Some(limits), Some(usage)) => {
            let breached = app
                .spend
                .data
                .as_ref()
                .map(breached_identities)
                .unwrap_or_default();
            let rows = build_rows(limits, usage, &breached);
            if rows.is_empty() {
                return vec![Line::from(
                    Span::from("no identities reported yet").dark_gray(),
                )];
            }
            let mut lines = Vec::new();
            for row in &rows {
                lines.extend(identity_lines(row, mode, width));
                lines.push(Line::default());
            }
            lines
        }
        (None, _) | (_, None) => match (&app.limits.error, &app.usage.error) {
            (Some(error), _) | (_, Some(error)) => vec![widgets::error_line(error)],
            _ => vec![widgets::loading_line("waiting for the console", app.frame)],
        },
    }
}

fn legend_line(app: &OverviewApp) -> Line<'static> {
    let mut spans = vec![
        Span::from("⚠").red(),
        Span::from(" breach").dark_gray(),
    ];
    if !app.env.embedded {
        spans.push(Span::from("  ·  q quit").dark_gray());
    }
    // Embedded (inside the herdr wrapper): markers only, so the legend
    // never overflows the nominal 42-column panel. The key hints live in
    // the wrapper's status bar, which knows the current focus.
    Line::from(spans)
}

/* ------------------------------- application ------------------------------- */

pub struct OverviewApp {
    pub base_url: String,
    pub env: OverviewEnv,
    pub limits: FetchState<models::LimitsResponse>,
    pub usage: FetchState<models::UsageResponse>,
    pub spend: FetchState<models::SpendGuardResponse>,
    /// When the most recent completed fetch failed: the instant its
    /// endpoint polls again (drives the unreachable banner countdown).
    next_retry: Option<Instant>,
    pub scroll: usize,
    pub frame: u64,
    pub quitting: bool,
}

impl OverviewApp {
    pub fn new(settings: &Settings, env: OverviewEnv) -> Self {
        Self {
            base_url: settings.base_url.clone(),
            env,
            limits: FetchState::default(),
            usage: FetchState::default(),
            spend: FetchState::default(),
            next_retry: None,
            scroll: 0,
            frame: 0,
            quitting: false,
        }
    }

    pub fn apply(&mut self, msg: OverviewMsg) {
        match msg {
            OverviewMsg::Limits(result) => {
                let ok = self.limits.record(result);
                self.finish(Endpoint::Limits, ok);
            }
            OverviewMsg::Usage(result) => {
                let ok = self.usage.record(result);
                self.finish(Endpoint::Usage, ok);
            }
            OverviewMsg::Spend(result) => {
                let ok = self.spend.record(result);
                self.finish(Endpoint::Spend, ok);
            }
        }
    }

    fn finish(&mut self, endpoint: Endpoint, ok: bool) {
        self.next_retry = if ok {
            None
        } else {
            Some(Instant::now() + endpoint.interval())
        };
    }

    fn console_down(&self) -> bool {
        self.next_retry.is_some()
    }

    /// Whole seconds until the next retry against a console that just
    /// failed, minimum 1 so the banner never shows "(retrying in 0s)".
    fn retry_in_secs(&self) -> u64 {
        self.next_retry
            .and_then(|at| at.checked_duration_since(Instant::now()))
            .map(|d| d.as_secs_f64().ceil() as u64)
            .unwrap_or(0)
            .max(1)
    }
}

fn endpoints_for() -> Vec<Endpoint> {
    vec![Endpoint::Limits, Endpoint::Usage, Endpoint::Spend]
}

fn handle_key(app: &mut OverviewApp, key: KeyEvent, notifies: &[Arc<Notify>]) {
    match key.code {
        KeyCode::Char('q') | KeyCode::Esc => app.quitting = true,
        KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => app.quitting = true,
        KeyCode::Char('r') => {
            for notify in notifies {
                notify.notify_one();
            }
        }
        KeyCode::Down | KeyCode::Char('j') => app.scroll = app.scroll.saturating_add(1),
        KeyCode::Up | KeyCode::Char('k') => app.scroll = app.scroll.saturating_sub(1),
        _ => {}
    }
}

/// The standalone full-screen entry (`aistui --overview`); the herdr
/// wrapper renders the same panel through draw_in().
pub fn draw(f: &mut Frame<'_>, app: &mut OverviewApp) {
    draw_in(f, app, f.area());
}

/// Renders the whole overview (header, note, banner, body, legend) into
/// any rect: the standalone mode passes the full frame area, the herdr
/// wrapper its right region.
pub fn draw_in(f: &mut Frame<'_>, app: &mut OverviewApp, area: Rect) {
    let note_rows = usize::from(app.env.note.is_some());
    let banner_rows = 3 * u16::from(app.console_down());
    let rows = Layout::vertical([
        Constraint::Length(1),                                            // header
        Constraint::Length(u16::try_from(note_rows).unwrap_or(u16::MAX)), // wrapper note
        Constraint::Length(banner_rows), // console-unreachable banner
        Constraint::Min(0),              // identity list
        Constraint::Length(1),           // legend + hints
    ])
    .split(area);

    render_header(f, app, rows[0]);
    if let Some(note) = app.env.note.clone() {
        let paragraph = Paragraph::new(Text::from(Line::from(format!(" {note}")).yellow()));
        f.render_widget(paragraph, rows[1]);
    }
    if app.console_down() {
        render_banner(f, app, rows[2]);
    }
    render_body(f, app, rows[3]);
    f.render_widget(Paragraph::new(Text::from(legend_line(app))), rows[4]);
}

fn render_header(f: &mut Frame<'_>, app: &OverviewApp, area: ratatui::layout::Rect) {
    let count = app
        .limits
        .data
        .as_ref()
        .map(|data| data.results.len())
        .unwrap_or(0);
    let dot = if app.console_down() {
        Span::from("●").red()
    } else {
        Span::from("●").green()
    };
    let mut left = vec![
        Span::from("ais overview").bold().cyan(),
        Span::from(format!("  {count} identities")).dark_gray(),
    ];
    if let Some(label) = app.env.label.clone() {
        left.push(Span::from(format!("  {label}")).cyan());
    }
    let right = vec![
        Span::from(crate::timefmt::clock_now()).dark_gray(),
        Span::from("  "),
        dot.clone(),
        Span::from(" "),
    ];
    let width = usize::from(area.width);
    let used = |left: &Vec<Span>, right: &Vec<Span>| {
        left.iter()
            .chain(right.iter())
            .map(|s| s.content.chars().count())
            .sum::<usize>()
    };
    // A narrow panel cannot always hold everything; drop the clock first,
    // then the identity count, and never let the halves glue together.
    let right = if used(&left, &right) > width {
        vec![Span::from(" "), dot.clone(), Span::from(" ")]
    } else {
        right
    };
    let left = if used(&left, &right) > width {
        vec![Span::from("ais overview").bold().cyan()]
    } else {
        left
    };
    let line = widgets::spaced_line(left, right, width);
    f.render_widget(Paragraph::new(Text::from(line)), area);
}

fn render_banner(f: &mut Frame<'_>, app: &OverviewApp, area: ratatui::layout::Rect) {
    let block = Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::new().red());
    let inner = block.inner(area);
    f.render_widget(block, area);

    let message = Line::from(format!(
        "Console unreachable at {} (retrying in {}s)",
        app.base_url,
        app.retry_in_secs()
    ))
    .red()
    .bold()
    .alignment(Alignment::Center);
    f.render_widget(Paragraph::new(Text::from(message)), inner);
}

fn render_body(f: &mut Frame<'_>, app: &mut OverviewApp, area: ratatui::layout::Rect) {
    let width = usize::from(area.width);
    let mut lines = Vec::new();
    lines.extend(overview_body(app, width));

    let visible = usize::from(area.height);
    widgets::clamp_scroll(&mut app.scroll, visible, lines.len());
    let offset = u16::try_from(app.scroll).unwrap_or(u16::MAX);
    let paragraph = Paragraph::new(Text::from(lines)).scroll((offset, 0));
    f.render_widget(paragraph, area);
}

/// Entry point for `aistui --overview`. Same lifecycle guarantees as the
/// tabbed dashboard: raw mode + panic hook from the caller, terminal
/// restored unconditionally in main().
pub async fn run(mut terminal: DefaultTerminal, settings: Settings) -> Result<()> {
    let env = OverviewEnv::from_env();
    let client =
        Arc::new(ConsoleClient::new(settings.clone()).context("failed to build HTTP client")?);

    let mut poller = spawn_poller(Arc::clone(&client));
    let mut app = OverviewApp::new(&settings, env);

    // Blocking reader thread bridged into the async world; it dies with the
    // process, which is fine since nothing else uses the terminal by then.
    let (event_tx, mut event_rx) = mpsc::unbounded_channel::<Event>();
    std::thread::spawn(move || {
        while let Ok(event) = crossterm::event::read() {
            if event_tx.send(event).is_err() {
                break;
            }
        }
    });

    let mut ticker = tokio::time::interval(Duration::from_millis(250));

    loop {
        tokio::select! {
            maybe = poller.msgs.recv() => match maybe {
                Some(msg) => app.apply(msg),
                None => break,
            },
            maybe = event_rx.recv() => match maybe {
                Some(event) => {
                    if let Event::Key(key) = event
                        && key.kind == KeyEventKind::Press
                    {
                        handle_key(&mut app, key, &poller.notifies);
                    }
                }
                None => break,
            },
            _ = ticker.tick() => app.frame = app.frame.wrapping_add(1),
        }
        if app.quitting {
            break;
        }
        terminal
            .draw(|frame| draw(frame, &mut app))
            .context("failed to draw frame")?;
    }
    Ok(())
}

/* ---------------------------------- tests ---------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::style::Color;
    use std::path::PathBuf;

    use crate::models::{
        IdentityRef, LimitResult, LimitWindow,
        SpendGuardAccount, SpendGuardResponse, TokscaleReport, UsageResult,
    };

    fn limit_result(identity: &str, windows: Vec<(&str, f64, Option<&str>)>) -> LimitResult {
        LimitResult {
            tool_name: None,
            provider: Some("anthropic".to_string()),
            identity: IdentityRef {
                name: Some(identity.to_string()),
                ..Default::default()
            },
            windows: windows
                .into_iter()
                .map(|(label, pct, reset)| LimitWindow {
                    label: Some(label.to_string()),
                    used_percent: Some(pct),
                    resets_at: reset.map(str::to_string),
                    note: None,
                })
                .collect(),
            status: Some("live".to_string()),
            error: None,
            captured_at: None,
            overage: None,
            manual_reset: None,
            quota_unknown: None,
            gemini_ultra: None,
            ledger: None,
            holds: Vec::new(),
        }
    }

    fn usage_result(identity: &str, cost: f64) -> UsageResult {
        UsageResult {
            provider: Some("anthropic".to_string()),
            identity: IdentityRef {
                name: Some(identity.to_string()),
                ..Default::default()
            },
            report: Some(TokscaleReport {
                total_cost: Some(cost),
                ..Default::default()
            }),
            error: None,
            extra_cost: None,
            real_cost: None,
            date_span: None,
            pending: false,
        }
    }

    #[test]
    fn compact_money_scales_for_narrow_panels() {
        assert_eq!(compact_money(0.0), "$0.00");
        assert_eq!(compact_money(12.34), "$12.34");
        assert_eq!(compact_money(3_800.0), "$3.8k");
        assert_eq!(compact_money(4_000.0), "$4k");
        assert_eq!(compact_money(1_234_567.0), "$1.2M");
        assert_eq!(compact_money(2_000_000.0), "$2M");
    }

    #[test]
    fn width_breakpoints_match_the_wrapper_panel_range() {
        assert_eq!(mode_for_width(44), Mode::Full);
        assert_eq!(mode_for_width(38), Mode::Full);
        assert_eq!(mode_for_width(30), Mode::Full);
        assert_eq!(mode_for_width(29), Mode::Compact);
        assert_eq!(mode_for_width(22), Mode::Compact);
        assert_eq!(mode_for_width(21), Mode::Bars);
        assert_eq!(mode_for_width(12), Mode::Bars);
    }

    #[test]
    fn rows_merge_costs_and_worst_windows_per_identity() {
        let limits = models::LimitsResponse {
            results: vec![
                limit_result(
                    "workco",
                    vec![("session", 18.0, Some("Sep 14")), ("week", 42.0, None)],
                ),
                limit_result("workco", vec![("session", 90.0, Some("Sep 15"))]),
                limit_result("personal", vec![("month", 7.0, None)]),
            ],
        };
        let usage = models::UsageResponse {
            results: vec![
                usage_result("workco", 100.0),
                usage_result("workco", 2_700.0),
                usage_result("solo", 4.5),
            ],
            pending: false,
        };

        let rows = build_rows(&limits, &usage, &BTreeSet::new());
        let names: Vec<&str> = rows.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, vec!["personal", "solo", "workco"]);

        let workco = &rows[2];
        assert_eq!(workco.est_cost, Some(2_800.0));
        assert_eq!(workco.session, Some(90.0));
        assert_eq!(workco.week, Some(42.0));
        assert_eq!(workco.month, None);
        assert_eq!(workco.reset.as_deref(), Some("Sep 15"));
        assert_eq!(workco.worst_window(), Some(('s', 90.0)));
    }

    #[test]
    fn spend_guard_breaches_flag_their_identities() {
        let response = SpendGuardResponse {
            accounts: vec![
                SpendGuardAccount {
                    breached: Some(true),
                    identities: vec!["acme-bedrock".to_string()],
                },
                SpendGuardAccount {
                    breached: Some(false),
                    identities: vec!["acme-dev".to_string()],
                },
                SpendGuardAccount {
                    breached: None,
                    identities: vec!["acme-degraded".to_string()],
                },
            ],
        };
        let breached = breached_identities(&response);
        assert!(breached.contains("acme-bedrock"));
        assert!(!breached.contains("acme-dev"));
        assert!(!breached.contains("acme-degraded"));

        let limits = models::LimitsResponse {
            results: vec![limit_result("acme-bedrock", vec![("week", 10.0, None)])],
        };
        let usage = models::UsageResponse { results: vec![], pending: false };
        let rows = build_rows(&limits, &usage, &breached);
        assert!(rows[0].breach);
    }

    #[test]
    fn full_mode_lines_fit_and_carry_bars_reset_and_cost() {
        let row = IdentityOverview {
            name: "workco".to_string(),
            est_cost: Some(3_800.0),
            session: Some(18.0),
            week: Some(42.0),
            month: None,
            reset: Some("Sep 14, 3:00 PM".to_string()),
            breach: false,
            quota_note: None,
            ultra_details: vec![],
        };
        for width in [30, 34, 38, 42, 44, 60] {
            let lines = identity_lines(&row, Mode::Full, width);
            assert_eq!(lines.len(), 2, "full mode renders two lines at {width}");
            for line in &lines {
                let used: usize = line.spans.iter().map(|s| s.content.chars().count()).sum();
                assert!(used <= width, "line overflows {width}: {used}");
            }
            let head = lines[0]
                .spans
                .iter()
                .map(|s| s.content.to_string())
                .collect::<String>();
            assert!(head.contains("workco"), "name visible at {width}: {head:?}");
            assert!(head.contains("$3.8k"), "compact cost visible at {width}");
            let bars = lines[1]
                .spans
                .iter()
                .map(|s| s.content.to_string())
                .collect::<String>();
            assert!(bars.contains('s'), "session label at {width}: {bars:?}");
            assert!(bars.contains('w'), "week label at {width}: {bars:?}");
            assert!(bars.contains("42%"), "week percent at {width}: {bars:?}");
        }
        // The reset text appears only when the bar row leaves room for it:
        // at the nominal 38-44 panel it is dropped (honest responsive
        // degradation), at wider panels it shows in full.
        let narrow = identity_lines(&row, Mode::Full, 44);
        let bars: String = narrow[1]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(
            !bars.contains("Sep 14"),
            "no room for reset at width 44: {bars:?}"
        );
        let wide = identity_lines(&row, Mode::Full, 70);
        let bars: String = wide[1]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(
            bars.contains("Sep 14, 3:00 PM"),
            "reset text at width 70: {bars:?}"
        );
    }

    #[test]
    fn full_mode_marks_breach() {
        let mut row = IdentityOverview {
            name: "acme-bedrock".to_string(),
            est_cost: Some(12.0),
            session: Some(100.0),
            week: None,
            month: None,
            reset: None,
            breach: true,
            quota_note: None,
            ultra_details: vec![],
        };
        let lines = identity_lines(&row, Mode::Full, 38);
        let head: String = lines[0]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(head.contains("⚠"), "breach marker present: {head:?}");
        let styles: Vec<_> = lines[0].spans.iter().map(|s| s.style).collect();
        assert!(
            styles.iter().any(|s| s.fg == Some(Color::Red)),
            "breach name red"
        );

        row.breach = false;
        let lines = identity_lines(&row, Mode::Full, 38);
        let head: String = lines[0]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(!head.contains("⚠"), "no breach marker without a breach");
    }

    #[test]
    fn compact_mode_renders_one_labelled_worst_bar() {
        let row = IdentityOverview {
            name: "workco".to_string(),
            est_cost: Some(3_800.0),
            session: Some(18.0),
            week: Some(42.0),
            month: None,
            reset: Some("Sep 14".to_string()),
            breach: false,
            quota_note: None,
            ultra_details: vec![],
        };
        for width in [22, 26, 29] {
            let lines = identity_lines(&row, Mode::Compact, width);
            assert_eq!(lines.len(), 2);
            let head: String = lines[0]
                .spans
                .iter()
                .map(|s| s.content.to_string())
                .collect();
            let bars: String = lines[1]
                .spans
                .iter()
                .map(|s| s.content.to_string())
                .collect();
            assert!(head.contains("workco") && head.contains("$3.8k"));
            // The worst window (week, 42%) wins the single bar.
            assert!(
                bars.contains('w'),
                "worst window letter at {width}: {bars:?}"
            );
            assert!(bars.contains("42%"));
            assert!(
                !bars.contains('s'),
                "only one bar in compact mode at {width}"
            );
            for line in [&lines[0], &lines[1]] {
                let used: usize = line.spans.iter().map(|s| s.content.chars().count()).sum();
                assert!(used <= width, "compact line overflows {width}: {used}");
            }
        }
    }

    #[test]
    fn bars_mode_is_a_single_labelless_line() {
        let row = IdentityOverview {
            name: "workco".to_string(),
            est_cost: Some(3_800.0),
            session: Some(18.0),
            week: Some(42.0),
            month: None,
            reset: None,
            breach: false,
            quota_note: None,
            ultra_details: vec![],
        };
        for width in [12, 18, 21] {
            let lines = identity_lines(&row, Mode::Bars, width);
            assert_eq!(lines.len(), 1, "bars mode is one line at {width}");
            let text: String = lines[0]
                .spans
                .iter()
                .map(|s| s.content.to_string())
                .collect();
            assert!(text.contains("42%"), "percent kept at {width}: {text:?}");
            assert!(
                !text.contains('w'),
                "no letters in pure-bar mode at {width}"
            );
            assert!(
                !text.contains("workco"),
                "no name in pure-bar mode at {width}"
            );
            let used: usize = lines[0]
                .spans
                .iter()
                .map(|s| s.content.chars().count())
                .sum();
            assert!(used <= width, "bars line overflows {width}: {used}");
        }
    }

    #[test]
    fn ultra_report_shows_allowance_reset_and_shares_in_panel_modes() {
        let ultra = serde_json::from_str(
            r#"{"provider":"google","identity":{"name":"sample-ultra"},"status":"cached","windows":[{"label":"month","usedPercent":26.5,"resetsAt":"30 Dec 07:00 ICT"}],"geminiUltra":{"remainingPercent":73.5,"modelShares":[{"model":"gemini-4-neon","percent":90.9}]}}"#,
        ).expect("valid report");
        let limits = models::LimitsResponse { results: vec![ultra] };
        let usage = models::UsageResponse { results: vec![], pending: false };
        let rows = build_rows(&limits, &usage, &BTreeSet::new());
        for (mode, width) in [(Mode::Full, 42), (Mode::Compact, 24)] {
            let text = identity_lines(&rows[0], mode, width)
                .into_iter()
                .flat_map(|line| line.spans)
                .map(|span| span.content.into_owned())
                .collect::<Vec<_>>()
                .join(" ");
            let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(text.contains("73.5% monthly remaining"), "{text}");
            assert!(text.contains("Resets 30 Dec 07:00 ICT"), "{text}");
            assert!(text.contains("gemini-4-neon 90.9%"), "{text}");
        }
    }

    #[test]
    fn three_bar_groups_drop_month_when_the_panel_is_too_narrow() {
        let row = IdentityOverview {
            name: "workco".to_string(),
            est_cost: Some(1.0),
            session: Some(10.0),
            week: Some(20.0),
            month: Some(30.0),
            ..Default::default()
        };
        let lines = identity_lines(&row, Mode::Full, 30);
        let bars: String = lines[1]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(
            bars.contains('s') && bars.contains('w'),
            "s/w kept at 30: {bars:?}"
        );
        assert!(
            !bars.contains('m'),
            "month drops before bars get cramped at 30: {bars:?}"
        );
        let used: usize = lines[1]
            .spans
            .iter()
            .map(|s| s.content.chars().count())
            .sum();
        assert!(used <= 30, "bar row overflows 30: {used}");
        // Wide panels keep all three categories.
        let wide = identity_lines(&row, Mode::Full, 44);
        let bars: String = wide[1]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(
            bars.contains('m'),
            "all three categories fit at 44: {bars:?}"
        );
    }

    #[test]
    fn quota_unknown_row_says_so_with_gateway_usage_in_every_mode() {
        let ultra: models::LimitResult = serde_json::from_str(
            r#"{"provider":"gemini","identity":{"name":"sample-ultra"},"status":"unavailable","quotaUnknown":true,"error":"AIS cannot read the quota","windows":[],"ledger":{"status":"ok","days":7,"requests":42},"holds":[{"kind":"quota"}]}"#,
        )
        .expect("synthetic limit row");
        let note = quota_note(&[&ultra]).expect("note");
        assert_eq!(note, "quota unknown, 42 gateway requests, 7d");
        let row = IdentityOverview {
            name: "sample-ultra".to_string(),
            quota_note: Some(note),
            ultra_details: vec![],
            ..Default::default()
        };
        for (mode, width, line) in [(Mode::Full, 44, 1), (Mode::Compact, 30, 1)] {
            let text: String = identity_lines(&row, mode, width)[line]
                .spans
                .iter()
                .map(|s| s.content.to_string())
                .collect();
            assert!(text.contains("quota unknown"), "{mode:?}: {text:?}");
            assert!(!text.contains("no window data"));
        }
        let bars: String = bars_line(&row, 12).spans.iter().map(|s| s.content.to_string()).collect();
        assert_eq!(bars, "quota ?");
    }

    #[test]
    fn windowless_rows_render_honestly_in_every_mode() {
        let row = IdentityOverview {
            name: "solo".to_string(),
            est_cost: None,
            session: None,
            week: None,
            month: None,
            reset: None,
            breach: false,
            quota_note: None,
            ultra_details: vec![],
        };
        let full = identity_lines(&row, Mode::Full, 38);
        let full_text: String = full[1]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(full_text.contains("no window data"));
        let compact = identity_lines(&row, Mode::Compact, 24);
        let compact_text: String = compact[1]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(compact_text.contains("no window data"));
        let bars = identity_lines(&row, Mode::Bars, 16);
        let bars_text: String = bars[0]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(bars_text.contains("no data"));
        // No cost reported renders as "-", never a fabricated $0.
        let head: String = full[0]
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(head.contains('-'));
    }

    #[test]
    fn embedded_legend_drops_the_key_hints_and_fits_the_nominal_panel() {
        let settings = Settings {
            base_url: String::new(),
            token: None,
            token_path: PathBuf::from("/synthetic/SYNTHETIC_FIXTURE/server.json"),
        };
        let mut app = OverviewApp::new(
            &settings,
            OverviewEnv {
                embedded: true,
                ..OverviewEnv::default()
            },
        );
        let embedded = legend_line(&app);
        let text: String = embedded
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(
            !text.contains("q quit"),
            "key hints live in the status bar: {text}"
        );
        assert!(
            text.chars().count() <= 42,
            "legend overflows the 42-col panel: {text}"
        );
        assert!(text.contains("breach") && !text.contains("focused"));

        app.env.embedded = false;
        let standalone = legend_line(&app);
        let text: String = standalone
            .spans
            .iter()
            .map(|s| s.content.to_string())
            .collect();
        assert!(
            text.contains("q quit"),
            "standalone keeps the q hint: {text}"
        );
    }

    #[test]
    fn the_overview_never_requests_the_removed_herdr_bridge() {
        let paths: Vec<&str> = endpoints_for().iter().map(|e| e.path()).collect();
        assert_eq!(paths, vec!["/api/limits", "/api/usage", "/api/spend-guard"]);
        assert!(paths.iter().all(|path| !path.contains("herdr")));
    }

    #[test]
    fn a_healthy_console_shows_no_unreachable_banner() {
        use ratatui::Terminal;
        use ratatui::backend::TestBackend;

        let settings = Settings {
            base_url: String::new(),
            token: None,
            token_path: PathBuf::from("/synthetic/SYNTHETIC_FIXTURE/server.json"),
        };
        let mut app = OverviewApp::new(&settings, OverviewEnv::default());
        // Every endpoint the poller uses answers: nothing may mark the console down.
        app.apply(OverviewMsg::Limits(Ok(models::LimitsResponse {
            results: vec![limit_result("workco", vec![("session", 18.0, None)])],
        })));
        app.apply(OverviewMsg::Usage(Ok(models::UsageResponse {
            results: vec![usage_result("workco", 4.5)],
            pending: false,
        })));
        app.apply(OverviewMsg::Spend(Ok(SpendGuardResponse::default())));
        assert!(!app.console_down());

        let mut terminal = Terminal::new(TestBackend::new(42, 16)).unwrap();
        terminal.draw(|f| draw(f, &mut app)).unwrap();
        let text: String = terminal
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|cell| cell.symbol())
            .collect();
        assert!(!text.contains("unreachable"), "banner shown: {text}");
        assert!(text.contains("workco"));
    }
}
