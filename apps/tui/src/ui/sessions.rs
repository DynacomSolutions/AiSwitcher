//! Tab 6: active sessions (changed in the last 15 minutes, every directory) from the session
//! tree route, grouped per tool and identity, subagents indented under their
//! parent. Scrollable.

use ratatui::Frame;
use ratatui::layout::Rect;
use ratatui::style::Stylize;
use ratatui::text::{Line, Span, Text};
use ratatui::widgets::Paragraph;

use crate::app::App;
use crate::models::{SessionNode, SessionTreeResponse, SessionTreeSlice};
use crate::timefmt;
use crate::ui::widgets;

const TAB_INDEX: usize = 5;

pub fn render(f: &mut Frame<'_>, app: &mut App, area: Rect) {
    let block = widgets::panel("Sessions");
    let inner = block.inner(area);
    f.render_widget(block, area);
    if inner.area() == 0 {
        return;
    }

    let lines: Vec<Line> = match &app.sessions.data {
        Some(data) => build_view(data, timefmt::now_ms()),
        None => match app.sessions.error.as_deref() {
            Some(message) => vec![widgets::error_line(message)],
            None => vec![widgets::loading_line(
                "waiting for /api/sessions/tree",
                app.frame,
            )],
        },
    };

    let visible = usize::from(inner.height);
    widgets::clamp_scroll(&mut app.scrolls[TAB_INDEX], visible, lines.len());
    let offset = u16::try_from(app.scrolls[TAB_INDEX]).unwrap_or(u16::MAX);
    f.render_widget(Paragraph::new(Text::from(lines)).scroll((offset, 0)), inner);
}

/// The tab body for one answer. A console whose archive has no data answers 200
/// with `available: false` and a reason: that is shown as an error, never as
/// "no active sessions".
pub fn build_view(data: &SessionTreeResponse, now_ms: i64) -> Vec<Line<'static>> {
    if data.available == Some(false) {
        let reason = data
            .reason
            .as_deref()
            .unwrap_or("the console has no session data to show");
        return vec![widgets::error_line(&format!(
            "sessions not available: {reason}"
        ))];
    }
    build_lines(&data.tools, now_ms)
}

pub fn build_lines(tools: &[SessionTreeSlice], now_ms: i64) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    let mut any = false;
    for slice in tools {
        any |= push_group(&mut lines, slice, now_ms);
    }
    if !any {
        lines.push(Line::from(
            Span::from("no active sessions (none changed in the last 15 minutes)").dark_gray(),
        ));
    }
    lines
}

fn updated_ms(node: &SessionNode) -> i64 {
    node.updated_at
        .as_deref()
        .and_then(timefmt::parse_to_ms)
        .unwrap_or(0)
}

/// Nodes in display order: roots (and orphans) newest first, each followed by
/// its children, newest first. Depth comes from the server.
pub fn ordered(nodes: &[SessionNode]) -> Vec<&SessionNode> {
    let ids: std::collections::HashSet<&str> =
        nodes.iter().filter_map(|n| n.id.as_deref()).collect();
    let is_root =
        |n: &SessionNode| n.depth == 0 || n.parent_id.as_deref().is_none_or(|p| !ids.contains(p));
    let mut roots: Vec<&SessionNode> = nodes.iter().filter(|n| is_root(n)).collect();
    roots.sort_by_key(|n| std::cmp::Reverse(updated_ms(n)));
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for root in roots {
        push_tree(root, nodes, &mut out, &mut seen);
    }
    out
}

fn push_tree<'a>(
    node: &'a SessionNode,
    nodes: &'a [SessionNode],
    out: &mut Vec<&'a SessionNode>,
    seen: &mut std::collections::HashSet<*const SessionNode>,
) {
    if !seen.insert(node as *const SessionNode) {
        return;
    }
    out.push(node);
    let Some(id) = node.id.as_deref() else { return };
    let mut kids: Vec<&SessionNode> = nodes
        .iter()
        .filter(|n| n.parent_id.as_deref() == Some(id) && n.depth > 0)
        .collect();
    kids.sort_by_key(|n| std::cmp::Reverse(updated_ms(n)));
    for kid in kids {
        push_tree(kid, nodes, out, seen);
    }
}

/// Returns whether the slice contributed anything visible.
fn push_group(lines: &mut Vec<Line<'static>>, slice: &SessionTreeSlice, now_ms: i64) -> bool {
    if slice.nodes.is_empty() && slice.error.is_none() {
        // "never used this tool" and "tool has no tree reader" are not worth a header.
        return false;
    }
    let tool = slice.tool.clone().unwrap_or_else(|| "?".to_string());
    let identity = slice.identity.clone().unwrap_or_else(|| "?".to_string());
    lines.push(Line::from(vec![
        Span::from(format!("{tool} · {identity} ")).cyan().bold(),
        Span::from(format!("({})", slice.nodes.len())).dark_gray(),
    ]));

    for node in ordered(&slice.nodes) {
        let indent = "  ".repeat(usize::try_from(node.depth).unwrap_or(0).min(6) + 1);
        let label = widgets::ellipsize(node.title.as_deref().unwrap_or("untitled"), 46);
        let short_id = node
            .id
            .as_deref()
            .map(|id| id.chars().take(8).collect::<String>())
            .unwrap_or_default();
        let rel = node
            .updated_at
            .as_deref()
            .map(|at| timefmt::rel_from_str(at, now_ms))
            .unwrap_or_else(|| "-".to_string());
        let mut spans = vec![
            Span::from(format!("{indent}{label}")),
            Span::from(format!("  #{short_id}")).dark_gray(),
            Span::from(format!("  {rel}")).dark_gray(),
        ];
        if node.in_progress {
            spans.push(Span::from("  live").green());
        }
        lines.push(Line::from(spans));
    }
    if let Some(error) = &slice.error {
        lines.push(Line::from(Span::from(format!("  error: {error}")).red()));
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::SessionTreeResponse;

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

    const TREE: &str = r#"{"tools":[
      {"tool":"claude","identity":"alice","nodes":[
        {"id":"aaaaaaaa1111","title":"older root","updatedAt":"2026-12-01T00:00:00.000Z","inProgress":false,"depth":0},
        {"id":"bbbbbbbb2222","title":"newer root","updatedAt":"2026-12-02T00:00:00.000Z","inProgress":true,"depth":0},
        {"id":"aaaaaaaa1111/sub","parentId":"aaaaaaaa1111","title":"child task","updatedAt":"2026-12-01T01:00:00.000Z","depth":1},
        {"id":"orphan/x","parentId":"gone","title":"orphan task","updatedAt":"2026-11-30T00:00:00.000Z","depth":0}
      ]},
      {"tool":"opencode","identity":"bob","nodes":[],"unavailable":"no session tree reader implemented"},
      {"tool":"codex","identity":"carol","nodes":[],"error":"read failed"}
    ]}"#;

    #[test]
    fn orders_roots_newest_first_with_children_under_their_parent() {
        let data: SessionTreeResponse = serde_json::from_str(TREE).unwrap();
        let order: Vec<_> = ordered(&data.tools[0].nodes)
            .iter()
            .map(|n| n.title.clone().unwrap())
            .collect();
        assert_eq!(
            order,
            ["newer root", "older root", "child task", "orphan task"]
        );
    }

    #[test]
    fn renders_groups_children_live_marker_and_errors() {
        let data: SessionTreeResponse = serde_json::from_str(TREE).unwrap();
        let out = text(&build_lines(&data.tools, 1_796_256_000_000));
        assert!(out.contains("claude · alice (4)"));
        assert!(out.contains("    child task"), "child is indented: {out}");
        assert!(out.contains("live"));
        assert!(out.contains("#bbbbbbbb"));
        assert!(
            !out.contains("opencode"),
            "a tool with no reader renders no header"
        );
        assert!(out.contains("codex · carol (0)") && out.contains("error: read failed"));
    }

    #[test]
    fn empty_answer_says_so() {
        let out = text(&build_lines(&[], 0));
        assert!(out.contains("no active sessions"));
    }

    #[test]
    fn an_archive_with_no_data_is_an_error_not_no_sessions() {
        let data: SessionTreeResponse = serde_json::from_str(
            r#"{"tools":[],"source":"store","available":false,"reason":"no transcript shipper has reported yet"}"#,
        )
        .unwrap();
        let out = text(&build_view(&data, 0));
        assert!(out.contains("sessions not available"));
        assert!(out.contains("no transcript shipper has reported yet"));
        assert!(!out.contains("no active sessions"));
    }

    #[test]
    fn an_available_empty_archive_and_a_host_answer_still_say_no_active_sessions() {
        for body in [
            r#"{"tools":[],"source":"store","available":true}"#,
            r#"{"tools":[]}"#,
        ] {
            let data: SessionTreeResponse = serde_json::from_str(body).unwrap();
            assert!(text(&build_view(&data, 0)).contains("no active sessions"));
        }
    }
}
