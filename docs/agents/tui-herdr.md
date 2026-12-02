# ais tui status page, ais herdr

_Moved unchanged from the former monolithic AGENTS.md (original line numbers: 3317-3341 3594-3713). Read before touching this area._

### `ais tui` status page (2026-09-10)

- Tab 1 (Status) leads with an "Identity cost and limits" panel: one row per
  identity and provider, merged live from `/api/limits` + `/api/usage`. It
  follows the provider-first views rule: the tool never appears; a Pi/OpenCode
  identity contributes one row per upstream provider it actually answers for.
- Columns: IDENTITY, PROVIDER (with the limits fetch-state glyph: `●` live,
  `○` cached, `✗` unavailable), EST $, REAL $, LIMITS (worst window as a
  gauge), RESETS (the worst window's scheduled reset, plus a blocking note
  like "credits depleted" and any `manualReset.availableCount` credits),
  ERROR. The full per-window detail stays on the Limits and Usage tabs.
- The EST/REAL split is the real-vs-estimate distinction, preserved: EST $ is
  tokscale's token-estimate valuation of local token counts (never billed);
  REAL $ is provider-reported billed spend from `extraCost`/`overage`
  (`spentUsd`, or the provider's own status wording when no figure exists;
  `-` when the provider has no overage concept at all). AWS Bedrock rows
  feed the same column from the usage payload's `realCost` (Cost Explorer
  month-to-date + the enforced budget's limit, rendered `$actual/$limit`);
  only an ANSWERED query maps, so an errored real fetch never renders as a
  confirmed zero.
- Polling reuses the shared per-endpoint loops: status/processes 3s,
  limits/usage 60s (server caches 45s); `r` on the status tab refreshes all
  four sources. Scan requests use a per-endpoint client timeout (50s limits,
  70s usage) that outlasts the console's server-side scan budget, so a
  cold-cache poll is waited out rather than aborted mid-scan.

## Herdr bridge, tab titles and swap continue (removed, 2 Dec 2026)

The owner removed these on 2 Dec 2026: the console Herdr tab, the server
endpoint `GET /api/herdr-bridge` and its scheduler, the Herdr tab titles set by
the session sidecar and the Pi extension, the `herdr` row of `ais upgrade`, and
the Herdr-driven `ais claude-swap continue` step. See `history.md`.

`ais herdr` and `apps/tui/src/herdr.rs` stay for now. The live image tty1 boot
runs `exec /usr/bin/ais herdr` (`image/archiso/airootfs/etc/profile.d/ais-live-boot.sh`)
and Herdr stays installed in the live image. In live mode the command only execs
the raw herdr client. Outside live mode the right-hand overview panel no longer has
a highlight source: it shows "no highlight source: bridge unreachable". An open
owner question decides whether to cut `ais herdr` down to the raw launcher and drop
the overview mode.

## `ais herdr` wrapper (2026-09-11, task-ais-herdr-wrapper)

`src/cli/herdr.ts` + `apps/tui/src/overview.rs` implement the user-facing
wrapper: `ais herdr` opens a dedicated `ais-herdr` tmux session with the
REAL herdr client on the LEFT pane and `aistui --overview` on the RIGHT
pane, landing focus on herdr. The overview is a MODE of aistui (same
binary, `--overview` argv flag), not a second binary: a compact,
width-responsive single screen (per identity: estimated cost, session/week
(/month) limit bars, next reset, spend-guard breach marker) that highlights
the identities whose herdr panes are open on the left, formerly driven by
`/api/herdr-bridge` (removed; the panel now shows no highlights).

- **herdr is never bundled, vendored, or installed by ais.** The wrapper
  only LOCATES the user's own binary through `resolveHerdrBinary()`
  (shared/herdr-bin.ts: AIS_HERDR_BIN override > PATH > ~/.local/bin/herdr)
  and executes it; a missing herdr is a clear error. herdr updates stay fully independent
  (`ais upgrade` no longer has a herdr row).
- **Session semantics.** `ais-herdr` exists -> attach (never duplicate);
  `--new` kills and recreates; `--panel-width=N` (16..80, default 42)
  sizes the right pane via `split-window -l`; `--panel-cmd=<cmd>` replaces
  the panel command for power users; `--raw` execs plain herdr with no
  wrapper at all; `--tmux-socket=<name>` / `AIS_TMUX_SOCKET` runs the whole
  thing on an isolated tmux server (how the live verification below ran
  without touching the user's session); stdin that is not a TTY creates
  the session detached and prints the attach command instead of attaching
  (scripting/headless use).
- **Nesting guard.** Running tmux inside a herdr pane (herdr panes carry
  `HERDR_*` env vars, verified live: HERDR_PANE_ID, HERDR_WORKSPACE_ID)
  or inside another tmux (`TMUX`) is refused with a `--force` escape
  hatch; nested pane-managers are a foot-gun.
- **Honest failure display.** The window sets `remain-on-exit on`, so a
  dead herdr client (e.g. `--remote` against a host without herdr) keeps
  its last output visible instead of vanishing with the pane.
- **Console credentials never touch argv.** AIS_CONSOLE_URL /
  AIS_CONSOLE_TOKEN reach the right pane through `tmux set-environment`
  (session env, inherited by panes spawned afterwards), the same
  never-print-the-token discipline as everywhere else.
- **Remote mode.** `--remote=<ssh-target>` runs `herdr --remote <target>`
  on the left (herdr's own documented form, verified against 0.8.2). The
  right panel then defaults to LOCAL ais data with
  `AIS_OVERVIEW_BRIDGE=off`: the local bridge describes LOCAL panes, which
  are not the ones on screen, so highlighting from it would be fabricated.
  `--remote-ais` additionally mirrors the remote machine's console: the
  hidden `ais __herdr_panel --remote=<target>` subcommand (running INSIDE
  the right pane, so the tunnel's lifetime is exactly the pane's) reads
  the remote's `~/.ais/web/server.json` over ssh (BatchMode + strict host
  key checking, same discipline as sync), starts `ssh -N -L
  127.0.0.1:<free>:127.0.0.1:<remote-port>`, verifies the tunnelled
  console answers, and execs `aistui --overview` against it with the
  remote token. ANY failure (no server.json, ssh refused, tunnel dead)
  tears the tunnel down and falls back to the LOCAL console with
  AIS_OVERVIEW_NOTE explaining it - the panel never fakes a remote view,
  and the bridge stays off in that case for the same
  wrong-highlight-source reason as above.
