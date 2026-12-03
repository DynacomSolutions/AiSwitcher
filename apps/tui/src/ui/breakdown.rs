//! Tab 8 (index 7): per-tool-call token & cost breakdown, bar style.
//!
//! The series route answers day rows for every identity; the tab sums them
//! over the window per (kind, name). `,` / `.` cycle the identity this view
//! renders. Every number is an ESTIMATE off local
//! session logs: output tokens are split evenly across a turn's tool calls
//! and prompt-side tokens sit on the "chat" row (see the collector's
//! attribution rule in src/cli/usage/breakdown.ts).

use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::Stylize;
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::Paragraph;

use crate::app::App;
use crate::models::{BreakdownCategory, BreakdownSeries};
use crate::ui::widgets;

const TAB_INDEX: usize = 7;
/// Top consumers rendered before the list truncates.
const MAX_ROWS: usize = 12;
const BAR_WIDTH: usize = 18;
const NAME_WIDTH: usize = 26;

const KIND_LABELS: [&str; 5] = ["chat", "mcp", "edit", "web", "tool"];

fn kind_label(category: &BreakdownCategory) -> &'static str {
    match category.kind.as_deref() {
        Some("conversation") => KIND_LABELS[0],
        Some("mcp") => KIND_LABELS[1],
        Some("edit") => KIND_LABELS[2],
        Some("web") => KIND_LABELS[3],
        Some("tool") => KIND_LABELS[4],
        _ => "-",
    }
}

fn kind_style(category: &BreakdownCategory) -> ratatui::style::Style {
    use ratatui::style::Style;
    match category.kind.as_deref() {
        Some("mcp") => Style::new().cyan(),
        Some("edit") => Style::new().green(),
        Some("web") => Style::new().yellow(),
        _ => Style::new().dark_gray(),
    }
}

pub fn render(f: &mut Frame<'_>, app: &mut App, area: Rect) {
    let block = widgets::panel("Breakdown");
    let inner = block.inner(area);
    f.render_widget(block, area);
    if inner.area() == 0 {
        return;
    }

    let lines: Vec<Line> = match &app.breakdown.data {
        Some(data) if data.identities.is_empty() && !data.complete => {
            vec![widgets::loading_line(
                "collecting breakdown (rollup still building)",
                app.frame,
            )]
        }
        Some(data) if data.identities.is_empty() => {
            vec![Line::from(
                Span::from("no breakdown results reported").dark_gray(),
            )]
        }
        Some(data) => {
            let count = data.identities.len();
            app.breakdown_selection = app.breakdown_selection.min(count.saturating_sub(1));
            render_result(data, app.breakdown_selection, count)
        }
        None => {
            let line = match app.breakdown.error.as_deref() {
                Some(message) => widgets::error_line(message),
                None => widgets::loading_line("waiting for /api/usage/breakdown/series", app.frame),
            };
            vec![line]
        }
    };

    widgets::clamp_scroll(
        &mut app.scrolls[TAB_INDEX],
        usize::from(inner.height),
        lines.len(),
    );
    let skip = app.scrolls[TAB_INDEX];
    let text = Text::from(lines.into_iter().skip(skip).collect::<Vec<_>>());
    f.render_widget(Paragraph::new(text), inner);
}

pub fn render_result(data: &BreakdownSeries, index: usize, count: usize) -> Vec<Line<'static>> {
    let entry = &data.identities[index];
    let name = entry.identity.as_deref().unwrap_or("?");
    let mut identity = name.to_string();
    if entry.kind.as_deref() == Some("pool") {
        identity = format!("{identity} (pool)");
    }
    if entry.retired {
        identity = format!("{identity} (retired)");
    }
    let tool = entry.tool.as_deref().unwrap_or("?");
    let since = data
        .range
        .from
        .as_deref()
        .map_or_else(|| "all time".to_string(), |from| format!("since {from}"));
    let since = match data.zone.as_deref() {
        Some(zone) => format!("{since} ({zone})"),
        None => since,
    };
    let files = entry
        .files_read
        .map(|n| format!(" · {n} file{}", if n == 1 { "" } else { "s" }))
        .unwrap_or_default();

    let mut lines = Vec::new();
    lines.push(Line::from(vec![
        Span::from(format!("{identity} ({tool})")).cyan().bold(),
        Span::from(format!("  {since}{files} · result {}/{}", index + 1, count)).dark_gray(),
    ]));

    // A rollup that is not built is shown as such, never as zero spend.
    match entry.state.as_deref() {
        Some("building") => {
            lines.push(Line::from(
                Span::from(format!(
                    "building: no rollup for {identity}/{tool} yet, figures follow when it finishes"
                ))
                .yellow(),
            ));
            return lines;
        }
        Some("missing") => {
            lines.push(Line::from(
                Span::from(format!(
                    "unavailable for {identity}/{tool}: the last rollup build failed"
                ))
                .yellow(),
            ));
            return lines;
        }
        Some("stale") => {
            let behind = entry
                .files_behind
                .map(|n| format!(", {n} files behind"))
                .unwrap_or_default();
            lines.push(Line::from(
                Span::from(format!(
                    "stale: the rollup may lag{behind}; these are the last good sums"
                ))
                .yellow(),
            ));
        }
        _ => {}
    }

    let categories = data.categories_for(index);
    let total_cost: f64 = categories.iter().map(|c| c.est_cost_usd).sum();
    let total_calls: f64 = categories.iter().map(|c| c.call_count).sum();
    let total_output: f64 = categories.iter().map(|c| c.output_tokens).sum();
    let total_input: f64 = categories.iter().map(|c| c.input_tokens).sum();
    lines.push(Line::from(vec![
        Span::from(format!(
            "est {} total · {} calls · {} in / {} out tokens",
            widgets::money(total_cost),
            widgets::human_count(total_calls),
            widgets::human_count(total_input),
            widgets::human_count(total_output),
        ))
        .bold(),
        Span::from("  (estimated, never real billed spend)").dark_gray(),
    ]));
    if !data.complete {
        lines.push(Line::from(
            Span::from("partial: not every identity is ready or the rollup is still catching up")
                .yellow(),
        ));
    }
    if let (Some("gateway-ledger"), Some(from)) =
        (data.source.as_deref(), data.tool_data_from.as_deref())
    {
        lines.push(Line::from(
            Span::from(format!("tool data from {from}; earlier days count as chat only; per-name calls are a lower bound")).dark_gray(),
        ));
    }
    if data.truncated {
        lines.push(Line::from(
            Span::from("truncated: only the most expensive rows are listed").yellow(),
        ));
    }
    if !entry.unpriced_models.is_empty() {
        lines.push(Line::from(
            Span::from(format!(
                "no list price, not in the cost: {}",
                entry.unpriced_models.join(", ")
            ))
            .dark_gray(),
        ));
    }
    if !data.notes.is_empty() {
        lines.push(Line::from(Span::from(data.notes.join("; ")).dark_gray()));
    }
    lines.push(Line::default());

    if categories.is_empty() {
        lines.push(Line::from(
            Span::from("no tool-call rows in this window").dark_gray(),
        ));
    }
    for category in categories.iter().take(MAX_ROWS) {
        lines.push(category_line(category, total_cost));
    }
    if categories.len() > MAX_ROWS {
        lines.push(Line::from(
            Span::from(format!(
                "… {} more rows in the web UI",
                categories.len() - MAX_ROWS
            ))
            .dark_gray(),
        ));
    }
    lines.push(Line::default());
    lines.push(Line::from(
        Span::from(",/. switch identity · estimates from session logs, attribution is heuristic")
            .dark_gray(),
    ));
    lines
}

fn category_line(category: &BreakdownCategory, total_cost: f64) -> Line<'static> {
    let name = widgets::ellipsize(category.name.as_deref().unwrap_or("?"), NAME_WIDTH);
    let cost = category.est_cost_usd;
    let share = if total_cost > 0.0 {
        cost / total_cost
    } else {
        0.0
    };
    let bar = widgets::gauge(share * 100.0, BAR_WIDTH);
    Line::from(vec![
        Span::from(format!("{:>5} ", kind_label(category))).style(kind_style(category)),
        Span::from(format!("{name:<NAME_WIDTH$} ")),
        Span::from(bar).cyan(),
        Span::from(format!(" {:>9}", widgets::money(cost))),
        Span::from(format!(
            "  {:>5} calls",
            widgets::human_count(category.call_count)
        ))
        .dark_gray(),
        Span::from(format!(
            "  {:>7} in",
            widgets::human_count(category.input_tokens)
        ))
        .dark_gray(),
        Span::from(format!(
            "  {:>7} out",
            widgets::human_count(category.output_tokens)
        ))
        .dark_gray(),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(lines: &[Line<'_>]) -> String {
        lines
            .iter()
            .map(|l| {
                l.spans
                    .iter()
                    .map(|s| s.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn parse(json: &str) -> BreakdownSeries {
        serde_json::from_str(json).expect("synthetic series parses")
    }

    const READY: &str = r#"{
      "estimate": true, "source": "gateway-ledger", "toolDataFrom": "2026-11-20", "zone": "UTC",
      "range": {"from": "2026-11-03", "to": null},
      "identities": [
        {"id":"claude.alice","tool":"claude","identity":"alice","kind":"identity","state":"ready"},
        {"id":"claude.bob","tool":"claude","identity":"bob","kind":"identity","state":"building"}
      ],
      "days": ["2026-11-20","2026-11-21"],
      "kinds": ["conversation","tool"],
      "names": ["conversation","Bash"],
      "columns": {
        "day": [0,0,1], "kind": [0,1,1], "identity": [0,0,0], "name": [0,1,1],
        "calls": [2,3,4], "input": [100,0,0], "output": [10,20,30],
        "cacheRead": [0,0,0], "cacheWrite": [0,0,0], "costUsd": [0.5,0.25,0.25]
      },
      "rows": 3, "grain": "day", "truncated": false, "complete": false,
      "notes": ["Per-name call counts are a lower bound."]
    }"#;

    #[test]
    fn sums_days_per_kind_and_name_for_one_identity() {
        let data = parse(READY);
        let cats = data.categories_for(0);
        assert_eq!(cats.len(), 2);
        let bash = cats
            .iter()
            .find(|c| c.name.as_deref() == Some("Bash"))
            .unwrap();
        assert_eq!(bash.kind.as_deref(), Some("tool"));
        assert_eq!(bash.call_count, 7.0);
        assert_eq!(bash.output_tokens, 50.0);
        assert!((bash.est_cost_usd - 0.5).abs() < 1e-9);
        assert!(
            data.categories_for(1).is_empty(),
            "no rows for the building identity"
        );
    }

    #[test]
    fn ready_identity_keeps_the_estimate_label_and_flags_partial_data() {
        let data = parse(READY);
        let out = text(&render_result(&data, 0, 2));
        assert!(out.contains("alice (claude)"));
        assert!(out.contains("since 2026-11-03 (UTC)"));
        assert!(out.contains("estimated, never real billed spend"));
        assert!(out.contains("partial:"));
        assert!(out.contains("tool data from 2026-11-20"));
        assert!(out.contains("Per-name call counts are a lower bound."));
    }

    #[test]
    fn building_identity_says_so_and_shows_no_figures() {
        let data = parse(READY);
        assert!(data.is_building());
        let out = text(&render_result(&data, 1, 2));
        assert!(out.contains("building:"));
        assert!(!out.contains("est $"), "never a zero total: {out}");
    }

    #[test]
    fn missing_and_stale_states_are_honest() {
        let data = parse(
            r#"{"identities":[
              {"tool":"codex","identity":"x","state":"missing"},
              {"tool":"codex","identity":"y","state":"stale","filesBehind":2}],
              "kinds":[],"names":[],"columns":{}}"#,
        );
        assert!(text(&render_result(&data, 0, 2)).contains("last rollup build failed"));
        let stale = text(&render_result(&data, 1, 2));
        assert!(stale.contains("stale:") && stale.contains("2 files behind"));
        assert!(
            stale.contains("estimated"),
            "stale still labels the estimate"
        );
    }

    #[test]
    fn short_or_out_of_range_columns_do_not_panic() {
        let data = parse(
            r#"{"identities":[{"tool":"claude","identity":"a","state":"ready"}],
              "kinds":["tool"],"names":[],
              "columns":{"kind":[0,9],"identity":[0,0],"name":[5],"calls":[1],"costUsd":[1]}}"#,
        );
        assert_eq!(data.categories_for(0).len(), 2);
    }

    #[test]
    fn path_asks_for_30_days_grouped_by_identity_and_name() {
        // 2026-12-03T00:00:00Z
        let path = crate::app::breakdown_path(1_796_256_000_000);
        assert_eq!(
            path,
            "/api/usage/breakdown/series?from=2026-11-03&group=identity,name"
        );
    }
}
