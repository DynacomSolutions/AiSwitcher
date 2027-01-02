# Module map and overview

_Moved unchanged from the former monolithic AGENTS.md (original line numbers: 36-48 50-450). Read before touching this area._

Thin wrapper executables (`claude`, `codex`, `grok`, `kimi`, `zai`, `pi`, `opencode`) that
shadow the real Claude Code / Codex / Grok / Kimi Code / Pi CLIs on `PATH` (`zai`
is the exception, see below) and let you switch between
multiple isolated "identities" (each with its own config/auth directory) via
an explicit `--identity=<name>` flag, an inherited env var, automatic
directory-based detection, or an interactive picker as a last resort.
`zai` is not a real CLI's shim: it is a fake proxy identity name
this project invents for the real `crush` CLI (github.com/charmbracelet/crush,
a multi-provider terminal coding agent by Charm), configured to talk
to the ZAI/Z.ai provider (see the "zai case study", now on its third design).

## Module boundaries

```
src/
  identities/          the account-resolution engine — no process/OS concerns
    types.ts            Identity / IdentitiesFile / ToolConfig / ResolveOptions
    store.ts             load/validate/atomic-persist identities.json
    match.ts              directory-pattern grammar + specificity-scored matching,
                         isValidIdentityKey() (name/alias grammar)
    gemini-oauth.ts         Google One AI (Antigravity) OAuth: PKCE URL, paste-back parser, token
                             exchange/refresh, loadCodeAssist (fetch injectable; no client secret in the repo)
    gemini-grant.ts         the stored gemini grant (`<member store>/gemini/<identity>/antigravity.json`),
                             ensureFreshGeminiGrant (lock, 401 rule, invalid_grant and blocked markers); see provider-first.md
    gemini-eligibility.ts   which names may hold a gemini login (live in the Gemini account registry; retired or unknown excluded)
    bedrock-key.ts          the stored AWS Bedrock login (`<member store>/bedrock/<identity>/api-key.json` = `{ apiKey, region }`), the strict
                             region check `BEDROCK_REGION`, key/identity validation, fingerprint; see gateway.md "bedrock"
    grokbuild-key.ts        the stored Grok Build (T3 `cursor` driver) login (`<member store>/grokbuild/<identity>/api-key.json`), key
                             validation, fingerprint and ConnectRPC API-key exchange helper; see gateway.md "grokbuild"
    gemini-registry.ts      reads the Gemini account registry (a store row that replicas write to `.ais/gemini/identities.json`)
    subq-key.ts             the stored SubQ API key of one identity (`<member store>/subq/<identity>/api-key.json`, store row `.ais/gateway-members/subq/<identity>/api-key.json`); read, write, parse; see gateway.md, "SubQ"
    chrome-profile.ts       resolveChromeProfile(): override > identity-default chain (see below)
    tool-configs.ts          CLAUDE_CONFIG/CODEX_CONFIG/GROK_CONFIG/KIMI_CONFIG/ZAI_CONFIG/
                             PI_CONFIG, the one source of truth for each tool's
                             identitiesJsonPath, shared by claude.ts/codex.ts/grok.ts/kimi.ts/
                             zai.ts/open.ts/cli/*. PI_CONFIG additionally carries
                             singleInstanceDir (~/.pi/agent): pi launches ONE shared instance
                             exposing every identity in-app (see "pi single instance" below).
                             ZAI_CONFIG carries
                             realBinaryName ("crush", since "zai" is not a real
                             binary) and extraEnvVarNames (crush splits config from
                             session/model-cache data (see "zai case study" below))
    retired.ts              isRetired/activeIdentities/retire+unretire field helpers and
                             lastRetirementEventMs() (sync ordering); RetiredIdentityError
                             lives in errors.ts
    credential-paths.ts     credentialPathsForTool(): the on-disk credential files per tool
                             (server/auth.ts re-exports it)
    retire-credentials.ts    purgeRetiredIdentityCredentials(): deletes a retired identity's
                             credentials (files, crush.json api key,
                             same-named pi auth.json entry); never touches logs/DBs
    zai-auth.ts             writeZaiAuthFile(): read-modify-write into a zai identity's own
                             <configDir>/crush.json with its "zai" provider entry — the
                             non-interactive auth this design's whole existence depends on
    aws-profile.ts           identity -> AWS CLI profile resolution for AWS Bedrock
                             reporting (registry env > ~/.ais/config/aws-profiles.json;
                             region/account-id enriched from ~/.aws/config) +
                             isBedrockIdentity(); profile NAMES only, never credentials
    pi-auth.ts               one-shot, secret-silent import of the five provider-specific
                             AIS identities plus OpenCode Go into one Pi auth.json; plus the ADD-ONLY sync
                             primitives (readPiCredentialSources/planPiCredentialSync/syncPiCredentials)
    pi-extension-install.ts  self-heal installer that keeps the current AIS Pi
                             extension (embedded at build time via Bun's
                             `type: "text"` import attribute) in
                             $PI_CODING_AGENT_DIR/extensions/ais-identity.ts,
                             version-stamped so stale copies refresh; never throws
    resolve.ts             resolveIdentity(): the flag > env > dir-match > prompt/error chain;
                             single-instance tools (ToolConfig.singleInstanceDir - pi) take
                             resolveSingleInstanceIdentity() instead: NEVER prompts, never
                             errors on no-match, always launches the one shared dir (flag >
                             env override still honored; a match only seeds the in-app default)
    prompt.ts               @clack/prompts picker + create-new-identity flow
                             With pools registered, a chooser (Identity / Pool) opens first;
                             the pool list shows the canonical pools only (one per configDir:
                             legacy/sync duplicate records collapse to the first record, see
                             identities/pool/swap-pool.ts). Pre-selects the last pick per
                             tool, remembered by
                             last-identity.ts in ~/.ais/state/last-identity.json (mode 0600,
                             every read/write best-effort)
    errors.ts                typed IdentityResolutionError subclasses
    kimi-pool-config.ts      seedKimiPoolModelConfig(): a kimi pool launch seeds its
                             config.toml's non-credential model configuration once
                             from the current active member (default_model root key,
                             [secondary_model] table, missing models entries plus the
                             providers they reference; credential-shaped fields
                             stripped, non-empty api_key never copied; registry
                             re-read fresh; existing pool entries win; ordinary
                             identities untouched). Wired as src/kimi.ts's
                             beforeLaunch callback (runWrapper's beforeLaunch takes
                             (configDir, resolved)); see docs/agents/claude-swap-pools.md
    pool/gemini-pool.ts     the DERIVED Gemini `agent-pool` (no adapter, no folder, nothing stored): name, pool
                            identity and the limits row built from the gateway member rows; members come from
                            geminiPoolMemberNames. See docs/agents/gateway.md, "Pool entity"
  shared/              process/OS mechanics — no identity-resolution logic
    resolve-binary.ts    find the REAL claude/codex/grok/kimi/open/crush/pi binary,
                        self-recursion guard. Takes a `realBinaryName`, not a `toolName` —
                        zai's real binary is "crush", not "zai"
    herdr-bin.ts           resolveHerdrBinary(): AIS_HERDR_BIN override, then PATH,
                        then ~/.local/bin/herdr. Shared by the
                        `ais herdr` wrapper and `ais upgrade`'s herdr row; herdr is
                        never bundled, vendored, or installed by ais
    release-assets.ts    the one release-download layer: platformKeyFrom/platformKey
                        ("<os>-<cpu>" mapping), downloadAsset/downloadAssetAtomic
                        (public <tag>/latest redirect, GH_TOKEN/GITHUB_TOKEN API
                        path, temp+rename+chmod atomic install, destination
                        symlink never followed). Consumed by installer.ts,
                        `ais update` and the aistui self-heal
    aistui-bin.ts          resolveTuiBinary() (AIS_TUI_BIN > ~/.local/bin/aistui >
                        dev cargo checkout) + ensureAistuiBinary(): the ONE
                        self-heal download of aistui-<platform> from the release
                        matching the running ais (v<pkg.version>, latest-release
                        fallback), atomic into ~/.local/bin/aistui, no retry loop;
                        shared by `ais tui` and `ais herdr`'s panel
    exec.ts               Bun.spawn passthrough, signal relay, exit-code parity;
                          execveReal/execReal try execve first;
                          also defines IDENTITY_SESSION_MARKER (see below)
    execve.ts             libc execve via bun:ffi (Linux) or posix_spawn SETEXEC
                          (macOS): argv/envp block, signal and fd hygiene; every
                          failure returns a reason string
    darwin-proc.ts        macOS sysctl/proc_pidpath reads for the sidecar's PID watch
    session-sidecar.ts    detached `__session-sidecar` (registers the session with the
                          profile-sync daemon, PID-exit watch,
                          post-exit sync) and launchWithSession()
    cli-args.ts            strip --identity=/--desktop, detect non-interactive intent
                          (per-tool: claude's -p/--print, codex's `exec` subcommand,
                          grok's -p/--single or `agent` subcommand, kimi's -p/--prompt
                          or `acp` subcommand, zai's `run` subcommand, Pi's print/package modes)
    codex-backfill.ts      pre-launch recovery for Codex's orphaned state-DB
                          backfill lease; preserves its checkpoint and never
                          resets a database still owned by a live process
    launch-desktop.ts       best-effort --desktop launch (see below); also mirrors
                          extraEnvVarNames for tools (zai) that need more than one
    git-remote.ts, project-label.ts   plain-file git remote of a folder and the `org/repo` project label a launch
                          reports to the gateway (X-AIS-Project; Claude env, Codex -c; see gateway.md)
    project-headers.ts      the same header for Crush (zai: `crush.json` provider `extra_headers`) and OpenCode
                          (`OPENCODE_CONFIG_CONTENT` provider `options.headers`), gateway providers only
    project-context.ts      explicit project evidence (known owners, repository owners) and the learned working-folder
                          lookup (`CwdPrefixIndex`); see gateway.md, "Astra loop 6"
    run-wrapper.ts          wires the above together; shared by all eight proxy entrypoints;
                          also mirrors ToolConfig.extraEnvVarNames onto the spawned
                          child alongside the primary envVarName
    global-memory.ts       owns `~/.ais/memory/GLOBAL.md` and projects it through each
                          tool's mandatory native memory channel without creating a
                          second writable store
  acp/                 the relay between T3 Code and its ACP registry agents (`ais __acp_relay`):
                          relay.ts holds the rules (a failed turn answered `end_turn` becomes a
                          JSON-RPC error with its reason, a generic error message gets the detail
                          from `data`, an empty turn gets a notice; `pending:` `session/load|resume`
                          fails fast in 0 ms and real `session/load|resume` calls time out after
                          `sessionResumeTimeoutMs`, default 45 s; silence keepalives and active
                          tool-call heartbeats run every `KEEPALIVE_INTERVAL_MS` = 30 s across all
                          six ACP agents; steered `session/prompt` requests emit explicit
                          `_ais/steer_receipt` JSON-RPC extension notifications with a stable
                          correlation ID and `consumed`/`unconsumed_on_turn_end`/`rejected` state
                          before the turn-ending prompt response; every other line unchanged),
                          agy-turn.ts reads how an agy turn ended from its SQLite session DB,
                          verifies steer consumption against `steps` (`step_type = 14` + `step_type = 15`
                          `status = 3`, single-claim per index), and tails complete lines from agy
                          task logs (`pollToolOutput`, agy-only;
                          gateway.md, "Silence keepalive, active tool progress, and provider parity"),
                          browser-entry.ts builds the `ais-browser` MCP server that relay.ts adds to `session/new|load|resume` of kimi-code, zcode and glm-acp-agent (option `browserEntry`),
                          kimi-turn.ts reads how a kimi-code turn ended from its session log,
                          limit-snooze.ts snoozes and resumes a limited thread through T3's MCP tools; relay.ts option `limitInMessage` (agy only) reads a limit shown as the final chat message (gateway.md, "Gemini (agy) usage limit"), option `cancelOrphanedAsks` (agy only) cancels asks the client never answered before the next prompt (gateway.md, "Orphaned question cards"),
                          question-form.ts rewrites a ZCode or Kimi Code `elicitation/create`
                          question form so T3 0.1.7's card shows `enum` buttons (it ignores `oneOf`,
                          and effect-acp strips `enum` from an array field, so a Kimi multi-select
                          becomes a string field with `enum` and an "Options:" line), and maps the
                          answer back (Kimi keeps only a declared label; typed text is matched by
                          exact label, an option number when no label has a digit, or a yes word for
                          the one safe "(Recommended)" option, never by prefix; no match passes
                          unchanged),
                          relay-process.ts runs the agent and passes both streams. Installed by
                          `ais gateway t3-acp` (identities/t3-acp-relay.ts: launchers in
                          ~/.ais/t3/acp and the executable override in T3 Code's settings.json).
                          See gateway.md, "T3 Code ACP agents"
  t3/instances/        T3 Code provider instances from the live gateway app list: plan.ts (ids and
                          kinds, claude, codex, opencode, grok, kimi, zai, gemini, subq; a zai ACP
                          instance takes the anthropic-style app of its pool or identity), subq.ts (the SubQ
                          entry `t3-subq-<x>`: the OpenCode ACP agent and the folder `opencode.json` text; see
                          gateway.md, "SubQ (API key)"), gemini-opencode.ts (the Google AI Ultra Gemini entry
                          `t3-gemini-<x>-opencode`: the OpenCode ACP agent and the folder `opencode.json` text; see
                          gateway.md, "Gemini by login route"), zcode.ts (the Z.ai
                          entry: the ZCode CLI behind its ACP server; the provider file text, the
                          environment and the host launcher; see gateway.md, "Z.ai in T3 Code"), sync.ts (writes
                          settings.json and instance folders; removes the old grok ACP twin
                          `t3-grok-<x>-acp` and enables the native instance when the twin was enabled), live.ts (reads the apps), audit.ts
                          (`ais gateway t3-instances --audit`: every instance uses the gateway host
                          and an `aisg_` token), present.ts (is a gemini instance there: decides
                          whether `ais upgrade` installs the Antigravity CLI `agy`), agy.ts (the
                          `agy` arguments of its two forms (gateway, google), environment names,
                          login file path and placeholder login text of the gemini instances, and the
                          native `antigravity` switch `AIS_GATEWAY_AGY_NATIVE_BIN`), quota-source.ts
                          (the T3 `http` usage limit source for the Gemini Limits tab; the route it
                          reads is src/gateway/admin-t3-quota.ts), opencode-websearch-plugin.js and
                          opencode-websearch.ts (the OpenCode plugin that routes `websearch` to DonSeTch, and the
                          writer that installs it in every OpenCode instance folder and, through the ACP relay, in a pod identity folder; see opencode.md, "Web search through DonSeTch").
                          See gateway.md, "Gemini", "Gemini on T3's `antigravity` driver" and "T3 Limits tab for Gemini"
  mcp-gateway/         `ais mcp gateway` (src/cli/mcp.ts): one stdio MCP server with tool_search, tool_call
                          and tool_servers over every configured upstream MCP server. config.ts (the
                          `mcp-gateway.json` upstream list, no secret values), search.ts (local ranking,
                          `<server>__<tool>` names), upstreams.ts (lazy SDK clients, stdio and Streamable
                          HTTP, failure isolation), server.ts (the three tools, the 256 KiB result bound),
                          result-spill.ts (atomic `0600` spill for oversized image/audio/resource/structured parts).
                          See mcp-gateway.md
  sync/                SSH/rsync profile and usage-data synchronisation — machine-local
                          remote config, portable ~/ registries, staged additive exchange,
                          inter-process lock, and in-session/final reconciliation;
                          session-registry.ts (live sessions, one file each) and
                          profile-sync-daemon.ts (`ais __profile_sync_daemon`: one
                          30 s scan per identity root for all sessions; watch.ts
                          holds the stat-walk); profile-sync-service.ts installs
                          its user unit from `ais update` and install:shims;
                          store-sync-supervisor.ts keeps one `ais gateway store
                          sync` child running under that daemon while the
                          gateway's PostgreSQL credential store is configured
                          (gateway/host-sync.ts writes gateway refreshes into the
                          host login files and pushes new host logins);
                          t3-models-ticker.ts runs the T3 gateway model-list sync
                          (identities/t3-gateway-models.ts, `ais gateway t3-models`)
                          from that daemon every 10 minutes
   server/              the local console API behind `ais web` — thin HTTP wrappers around
                           the EXISTING engines (store/actions, limits fetchers, usage
                           aggregation, resume readers, zai auth writer), no new
                           identity logic; contract documented in docs/API.md
    app.ts                 Hono app assembly: every /api route, static serving of
                            apps/web/dist (hand-rolled, cwd-independent), uniform HttpError
                            mapping; createApp(deps) is fully injectable for tests
    usage-series.ts        `GET /api/usage/series`: the usage day cube (rows by day, provider, identity, pool, app,
                            consumer, model, source) built from the merged `/api/usage` payload and its gateway
                            view, columnar with dictionaries, ETag and gzip, week grain over 200,000 rows
    gateway-models.ts      `GET /api/models` and `/api/models/:id`: read-only proxy of the gateway
                            `GET /models-check` (index counts and one entry; `configured: false`
                            without a gateway admin)
    transcripts/           `GET /api/transcripts/status|sessions|transcript`: the transcript archive read
                            side (archive.ts: Postgres index + object store + gateway ledger join, part
                            checks; routes.ts). Reads no local folder. See gateway.md, "Transcript archive"
    serve.ts               Bun.serve wiring + server.json lifecycle (pid/port/token) +
                            findDistDir() discovery of the built WebUI
    guard.ts               request hardening: loopback Host allowlist (DNS-rebinding),
                            bearer-token OR loopback-peer auth, X-AIS-Console required on
                            every mutating method (CSRF guard, see design decisions)
    state.ts               server.json read/write/clear + token generation. Default
                            location ~/.ais/web; AIS_WEB_STATE_DIR relocates the whole
                            console state dir (server.json, auth-refresh state, file
                            backups) for contexts that share the host's ~/.ais but must
                            own separate lifecycle state: the k8s pod sets it to
                            /web/state (hostPath mount + hostPID otherwise put the pod's
                            daemon pid in the same server.json the host daemon manages,
                            and each side's stop/start churn killed the other's daemon)
    web-push.ts            Web Push with node:crypto only: VAPID key pair and browser
                            subscriptions in the console state dir (0600), RFC 8291
                            aes128gcm payload encryption, RFC 8292 VAPID JWT, sendToAll()
                            (drops endpoints the push service reports gone)
    reset-expiry-push.ts   ResetExpiryNotifier: hourly daemon check over the limits scan;
                            pushes once per unspent Claude grant / Codex credit at 7 days,
                            3 days and 24 hours before it ends (AIS_RESET_PUSH=0 opts out)
    expensive.ts           PollCache (TTL + in-flight dedupe) shared by the limits/usage
                            endpoints so BOTH frontends' live polling never hammers
                            upstream provider APIs; also maps query params onto the
                            ParsedArgs["flags"] shape the collectors already read
    widgets.ts             Headlamp widget panel API: panel mapping over the existing engines,
                            WidgetService (per-panel cache, via expensive.ts PollCache), the
                            handler of the optional read-only widgets listener
                            (AIS_WIDGETS_PORT) and strict port parsing
    processes.ts           /proc scan for running agent CLIs, attributed to identities via
                            IDENTITY_SESSION_MARKER in each process's environ; only the spend guard
                            reads it (the console shows no process table since 5 Dec 2026)
    gateway-agents.ts      the count of running agents: gateway sessions with a request in the last
                            10 min (AGENT_ACTIVE_WINDOW_MS); one source for /api/processes `gateway`
                            and the widget panel "agents"; the answer of /api/processes is `{ gateway }` only
    agent-pods.ts          running agent pods of namespace `agents` read as metadata only (in-cluster);
                            merged into the count by mergeAgentPods (every running pod is an agent)
    gateway-sessions.ts    agent sessions (active and historical) from the gateway ledger for
                            GET /api/sessions/gateway, with the fixed transcript cell text per row
    registries.ts          registry listing + all mutations via cli/identities/actions.ts's
                            pure functions + store.ts atomic save; optional apiKey at create
                            time forwarded to writeZaiAuthFile;
                            GATEWAY_ONLY_READERS adds a read-only row per gateway provider with
                            no tool config (gemini, subq), typed so a new one must add a reader
    auth.ts                per-identity auth health probes (file presence + shape +
                            expiry reads, never secret values) and fix actions: zai
                            key writes, kimi token refresh
                            (reuses fetchKimiLimits's refresh-on-expiry path), login
                            starts (managed flows with terminal handoff fallback) and
                            the legacy spawn-into-terminal path; also owns
                            credentialPathsForTool(), the single source of truth for
                            "what counts as credentials" shared by the probes and the
                            flow manager
    login-specs.ts         LOGIN_FLOW_SPECS: the per-tool managed login command, mode
                            (pty vs pipes) and paste capability; the terminal fallback
                            derives its args from the same table so the two never drift
    auth-refresh.ts        the daemon credential-renewal scheduler: REFRESHERS registry
                            (OAuth refreshers for codex/claude/grok/kimi,
                            see identities/oauth-refresh.ts), cadence (expiry-window +
                            daily keep-alive; claude: 1h window, no keep-alive), loud failures with escalation, skip/revoked
                            state persisted under the console state dir, and
                            lastRefreshFailure()/lastRefreshState() for the CLI consumers
    gateway-identities.ts  adds a login slot (claude, codex), a Gemini account, a SubQ account or a Bedrock account (derived registry row `.ais/bedrock/identities.json`; its key and region: `gatewayWriteBedrockKey`, `gatewayBedrockAuthEntries` in gateway-registry.ts) to a store registry row (compare-and-swap)
    subq-auth.ts           SubQ Auth page rows (`subqAuthEntries`): missing / ok by key fingerprint, fixable `subq-key`
    gemini-registry-migrate.ts  migrateGeminiRegistry: names that hold a login join the store-held Gemini registry (idempotent)
    gemini-login.ts        GeminiLoginManager: console-run Google One AI (Antigravity) OAuth
                            paste-back flow (PKCE, single use, 15 min), stores the grant
                            and pushes it to the credential store; Identities page rows
    login-flows.ts         LoginFlowManager: daemon-managed per-identity logins — spawns
                            the REAL CLI's own flow (resolveRealBinary, never the shim)
                            with piped stdio or a script-allocated PTY, surfaces the
                            auth URL/device code from its output (ANSI-stripped), tracks
                            status (waiting -> callback -> completed/failed/cancelled)
                            via process exit + credential-file fingerprints, injects
                            pasted codes on stdin for claude's paste path
    files.ts               whitelisted-root file browsing/editing (~/.ais, tool containers,
                            registered configDirs): dual lexical+realpath containment guards,
                            REPRODUCIBLE_JUNK_DIR_NAMES-filtered listings, 2 MB text cap,
                            binary sniffing, atomic writes with pre-edit backups under
                            <consoleWebDir>/file-backups/ (follows AIS_WEB_STATE_DIR)
  cli/                 the `ais` management CLI — no identity-resolution logic of its own
    dispatch.ts          top-level subcommand routing + uniform error->exit-code handling
    args.ts                minimal argv parser: positionals + --flag=value/--flag
    errors.ts               CliUsageError — bad flags/args, distinct from identities/errors.ts
    launch.ts                 `ais launch`: tool list (installed + active identity), offline warning,
                             then promptForIdentity and exec through ~/.local/bin/<tool> shim
                             with --identity/--pool; or start a local model (no identity)
    local/dispatch.ts          `ais local list|start`: local llama.cpp model (shared/local-models.ts)
    browser/                  `ais browser ...`: admin.ts (approve/list/revoke/agent-token; tokens and bindings are per (provider, identity), see browser.md), extension.ts
                             (`extension path|update [--from=<zip>]`: atomic install of the release asset
                             ais-browser-extension.zip into ~/.ais/browser-extension), dispatch.ts,
                             headers.ts + src/browser/headers.ts (`headers`, one registry per tool, no cross-provider read; the session label order, agent folder and session id lookup are in src/browser/session-label.ts, see browser.md: JSON headers for the gateway MCP endpoint, run by the Claude plugin's headersHelper and by Codex), mcp-config.ts (`mcp-config --tool=<provider>|all`: the `ais-browser` entry in the config file of each client, shapes in src/browser/clients.ts) and codex-config.ts (`codex-config`, the old name: calls mcp-config with `--tool=codex`), upload.ts (`upload`: files from
                             the agent's machine, posted to /browser/call). The shared MCP server is
                             the gateway: src/gateway/browser/mcp.ts (`POST|DELETE /browser/mcp`),
                             call path in gateway/browser/routing.ts; shared parts in
                             src/browser/mcp-core.ts, header builder in src/browser/mcp-launch.ts. Client registry in src/browser/clients.ts (one list per provider, renderers per client config file, `BROWSER_REGISTRIES`), file edits in src/browser/entry-file.ts. No launcher wiring: the Claude entry comes from the .ais plugin, the others from `mcp-config` or the relay (src/acp/browser-entry.ts).
                             Side-panel chat: src/gateway/chat/ (broker.ts turns and leases, store.ts and
                             pg-chat-store.ts, bus.ts, pod-transport.ts and kube-http.ts for the AgentSession
                             pods, acp.ts, frames.ts extension frames, catalog.ts picker list, token.ts per-chat
                             MCP token), frame types in src/browser/chat-protocol.ts, wiring in src/gateway/serve.ts.
                             Feature guide: docs/agents/browser.md
                           Transcript archive: src/gateway/transcripts/ (classify.ts which files, shipper.ts append-only
                             parts with resume and divergence, safe-open.ts symlink-safe read-only open, seal.ts gzip plus
                             optional age encryption of parts, index-store.ts Postgres index, object-store.ts S3 client,
                             migrate-plain.ts two-pass `.age` to plain `.gz` migrator and guarded cleanup helper,
                             serve.ts loop plus /healthz and /metrics; run by `ais gateway transcript-ship` in
                             src/cli/gateway/transcript-ship.ts and `ais gateway migrate-transcripts-plain` in
                             src/cli/gateway/migrate-transcripts-plain.ts; migrations 0025_transcripts and 0026_transcript_encryption). See gateway.md, "Transcript archive"
                           Device pairing (QR, no tunnel or kubectl): src/pair/ (payload.ts pure QR text for LAN and remote
                             modes, crypto.ts X25519 plus HKDF plus AES-GCM seal and verification code, lan-target.ts reverse-SSRF
                             guard on top of `classifyAddress()` in gateway/connect-guard.ts, lan-push.ts), gateway side in
                             src/gateway/device/ (pair.ts public start and poll, app-token.ts `POST /api/device/apps/:app/token`,
                             admin.ts approve, LAN push, devices list and revoke, types.ts; shared helpers in gateway/pair-common.ts,
                             also used by browser/pair.ts), tables in migration 0031_device_pairing, metric
                             `ais_gateway_device_pair_total`, CLI `ais gateway pair` in src/cli/gateway/pair.ts and qr-terminal.ts.
                             See gateway.md, "Device pairing"
                           Console jobs: src/gateway/console-jobs.ts and admin-console-jobs.ts (job table, leases, run reports; table
                             `gateway_console_jobs`, migration 0049), src/gateway/jobs/runner.ts (`LeaderJobRunner`), src/server/console-jobs-client.ts
                             (console client: per-job failure policy, injected admin). See console-web.md, "Console jobs in the gateway"
                           Model list check: src/gateway/models-check.ts (per identity and pool: the
                             provider list against the list of each app, with the result of each
                             stage; reuses models-union.ts and routes.ts), admin route
                             `GET /models-check`, console page apps/web/src/pages/models.tsx
                           Pool session affinity: src/gateway/affinity.ts (per-provider flags `AIS_GATEWAY_AFFINITY_<PROVIDER>`, memory plus
                             HoardDB KV pins by session key, never refuses a request), `prefer` argument of `pickIdentity` in
                             select.ts, outcome counter `ais_gateway_pool_affinity_total`; see gateway.md, "Pool session affinity"
                           SubQ (API key, OpenAI-compatible): src/gateway/providers/subq.ts (base `https://api.subq.ai/v1`,
                             bearer key, `refreshable: false`, `usageStyle` reads the request path: `/responses` is
                             Responses, the rest Chat Completions); credential loader in credentials.ts; see gateway.md, "SubQ"
                           AWS Bedrock: src/gateway/providers/bedrock.ts (Mantle for openai style, the native
                             runtime for anthropic style; host built from the credential's validated region; Bearer key)
                           Gemini (Google One AI Ultra, Antigravity): src/gateway/providers/gemini.ts
                             (adapter of the pass-through: the member's token and project, nothing else),
                             gemini-wire.ts (Code Assist path logic, the one body change, read-only answer
                             readers, list mapping, 429/503 classification, quota summary and credit parsing);
                             gemini-quota.ts (quota read and usage fetcher), gemini-ua.ts (the User-Agent of the gateway's own list and summary reads), gemini-state.ts (live model list, credit balances), gemini-fresh.ts (fresh account-window reading for the reserve) and gemini-reserve-limit.ts (native Google reserve refusal), gemini-settings.ts (owner setting `enabledCreditTypes`), codex-settings.ts (owner setting `creditIdentities`: Codex identities that may spend credits when full);
                             the CONNECT proxy for the three vendor usage hosts and pod-local health checks is src/gateway/usage-proxy.ts (shared address helpers and refusal labels: src/gateway/connect-guard.ts);
                             model-scan.ts reads the top-level `model` of a JSON body for app.ts and for the Gemini
                             adapter (no import of its own, so the adapter causes no cycle through the app);
                             the CLI read is src/cli/limits/gemini-limits.ts; the grant and its refresh are
                             src/identities/gemini-grant.ts; the owner's choice, against Google's terms: see
                             gateway.md, "Gemini"
    version.ts               `ais version` (reads package.json)
    help.ts                   `ais help` / bare `ais` / `--help`/`-h`
    update.ts                 `ais update`: re-downloads whichever of claude/codex/grok/kimi/
                             zai/pi/open/ais/aistui are already in ~/.local/bin, via
                             shared/release-assets.ts's downloadAssetAtomic
    upgrade.ts                 `ais upgrade`: ensures every installed AIS shim has its real
                             CLI installed/upgraded IN PARALLEL (one task per spec;
                              failures never abort siblings) — Claude/Codex/Kimi/Crush/Pi
                              in AIS's user-owned npm prefix, Grok through xAI's official
                              release installer; capability-checked native updaters are
                              only fallbacks. Installer children run through exec.ts's
                              captured spawnCaptured, so their output never interleaves
                              into the status list and is only surfaced on failure (and
                              in non-TTY failure reports); on a TTY the command renders
                              a live one-row-per-tool status list, on a pipe it prints
                              plain start/finish lines. Distinct from `ais update`, which
                              refreshes this project's own shims
    upgrade-agy.ts             pinned Antigravity CLI (`agy`) tarball install for `ais upgrade`: sha256
                                check before unpacking, atomic save as `agy` in the managed bin folder
    upgrade-zcode.ts           pinned ZCode CLI release deb install for `ais upgrade`: sha512 check,
                                `ar` read in TypeScript, `tar -xJ` of the `glm` bundle to `~/.ais/zcode/<v>`,
                                `zcode` shim in the managed bin folder; the `zcode-acp-server` pins
    provider-clis.ts           PROVIDER_CLIS: the CLI of every gateway provider (typed exhaustive), T3 kind
                                binaries, pins, `providerCliGaps` (the `cli` contract); `cli-pins.json` is its
                                committed copy for the cluster tests
    upgrade-pins.ts            `ais upgrade --pins`: the pins as JSON plus the installed version of `latest` CLIs
    upgrade-status.ts             pure status model behind `ais upgrade`'s status list:
                              rows + transition events + reducer + row formatting, no
                              process/terminal access, unit-testable without a TTY
    sync/dispatch.ts           `ais sync list|add|remove|now`; SSH aliases come from
                               ~/.ais/config/sync-v2.json and auth stays entirely in SSH config
    identities/
      actions.ts             pure (file: IdentitiesFile, ...) => void mutations — the only
                             place identity-mutation business logic lives outside identities/*
      resolve-tool.ts          --tool flag parsing + auto-resolve-when-unambiguous lookup,
                             written generically over N registries (TOOL_CONFIGS), not a
                             hardcoded claude/codex pair
      dispatch.ts               routes `ais identities <action> ...` to actions.ts
      list.ts show.ts create.ts chrome-overrides.ts   thin CLI-facing wrappers
    usage/
      tokscale.ts               tokscaleInvocationFor(): per-tool env-var mapping to scope
                               tokscale (github.com/junhoyeo/tokscale) at one identity's
                               data, + TokscaleReport/TokscaleEntry (its --json shape) +
                               resolveTokscaleCommand() (PATH, else bunx)
      breakdown.ts              collectIdentityBreakdown()/runBreakdownQuery(): per-tool-call
                               token & cost breakdown from local logs (claude projects JSONL,
                               codex rollout JSONL; streaming line reader, mtime/path-date
                               pruning); MCP servers roll up to mcp:<server> with per-tool
                               detail, edit/write tools group as kind "edit"; one documented
                               attribution rule (prompt-side tokens on the "conversation"
                               row, output split evenly across a turn's tool calls) and
                               explicit unavailable results for tools without per-call
                               local data; see the case study below before touching
      breakdown-daily.ts        sharded per-file daily cells (256 shards + subtotals), manifest and the
                               per-target rollup under <cache>/usage/breakdown-daily/;
                               refreshIdentityRollup() re-parses only changed files and rewrites only their
                               shards; removed sources are retained; refreshBreakdownRollups() is the
                               collector entry (breakdownRollups scan child: time and memory budget,
                               attempt mark, strikes, per-target lock); day zone = usageDayZone()
      breakdown-rollup-store.ts rollup types, atomic writes, temp cleanup, fileRev, byte-bounded RollupCache,
                               per-target lock, status.json (stale, failed) and progress.json
      breakdown-rollup-requests.ts  rollup root, key, and coalesced refresh markers (source-dirty
                               partitions and series reads leave them; the collector takes them)
      breakdown-series.ts       reader behind GET /api/usage/breakdown/series: selection (identity,
                               pool, tool), range, columnar answer, row cap and grain, ETag, console topic
                               revision; reads rollup files only, never scans
      (ledger source of the series, no collector: src/gateway/tools-rollup.ts attribution of ledger rows to tools,
                               tools-rollup-pg.ts pod-side daily rollup + reader, migration 0033_usage_tools_daily.sql,
                               src/server/gateway-tools.ts admin loader, src/server/breakdown-ledger.ts series builder;
                               the Projects, Repos and Orgs tabs likewise: src/gateway/projects-rollup-pg.ts, migration
                               0036_usage_projects_daily.sql, src/server/gateway-projects.ts loader and row mapping;
                               src/gateway/transcript-project.ts archive rule (session id, else account and hour), migration 0042;
                               src/gateway/project-knowledge-pg.ts explicit-only known labels, migration 0070;
                               src/gateway/project-recovery.ts + project-recovery-pg.ts historical blank-row recovery, migration 0074)
      pi-usage.ts providers.ts    recursive Pi JSONL usage reader + canonical upstream-provider
                               aliases; copied/forked messages are deduplicated before aggregation,
                               party members are provider-attributed, and native CLI bridges are marked
      aws-bedrock-usage.ts         Bedrock usage in two layers: LOCAL month-to-date
                                tokens + token-based EST. COST from the shared
                                session-log readers (shared/local-spend.ts) in the
                                normal columns, REAL AWS spend (Cost Explorer
                                UnblendedCost, SERVICE = "Amazon Bedrock") + budget
                                context in a separate realCost field rendered as a
                                sub-row (see the AWS Bedrock case study)
      run.ts                     collectTargets() (--tool/--identity filtering, every match
                               across registries — not an ambiguity error, unlike
                               resolve-tool.ts's resolveMutationTarget) + provider-first
                               native/Pi aggregation and CLI-bridge double-count prevention
      retained-sessions.ts        sessions a native export lost while their transcripts are gone:
                               kept as segments after the export's in the manifest, added to the
                               report rows and hourly; planBatchImport() for `ais usage import-batch`
      report.ts                   formatUsageReport(): provider-labelled table + trailing Errors section
      passthrough.ts               runPassthrough(): full tokscale (tui/graph/monthly/...) via
                               `-- <args>`, execReal'd with full stdio inheritance, scoped to
                               zero or exactly one identity — never "every identity" (see below)
      dispatch.ts                  splitPassthroughArgs() (raw "--" split, unit-testable
                               without touching execReal's process.exit) + routes `ais usage
                               [--identity=] [--tool=] [--json | -- <tokscale args>]`
    limits/
      dispatch.ts               `ais limits [identity] [--tool=] [--json] [--cached]
                                [--watch] [--interval=<s>]` — live/cached provider quota per
                                identity per PROVIDER (the views are provider-first; the tool is
                                collection provenance); identity is a positional, not --identity=
      collect.ts report.ts bar.ts watch.ts bucket.ts types.ts
                                per-target collection (each fetcher returns ONE RESULT PER
                                PROVIDER) + provider+identity aggregation across sources +
                                aligned table/bar report grouped by provider + --watch loop
      pi-limits.ts opencode-limits.ts
                                the multi-provider clients' adapters — one Pi/OpenCode identity
                                becomes several provider rows (see "provider-first limits for
                                the multi-provider clients" below); both thread an
                                `explicitTool` flag so an explicit `--tool=` question always
                                gets an answer row while an unscoped report omits
                                nothing-to-report sources
      aws-bedrock-limits.ts       AWS Budgets as the limits source for Bedrock-backed
                                identities (one COST budget = one month-category
                                window; see the AWS Bedrock case study)
      claude-limits.ts codex-limits.ts grok-limits.ts kimi-limits.ts zai-limits.ts
                                per-tool quota fetchers — kimi-limits.ts is a genuinely LIVE
                                fetch (GET api.kimi.com/coding/v1/usages with the OAuth token
                                from credentials/kimi-code.json, refreshing expired tokens via
                                auth.kimi.com), unlike grok's log-scrape — see the kimi case
                                study. zai-limits.ts is also a genuinely live fetch (GET
                                api.z.ai/api/monitor/usage/quota/limit with the static key from
                                that identity's own crush.json — no OAuth/refresh needed,
                                unlike kimi) — see the 2026-07-18 zai/Crush addendum.
                                kimi/zai both expose a per-credential entry point
                                (fetchKimiUsageForCredentials / fetchZaiQuotaForKey) so the
                                pi/opencode adapters can reuse the same live reads against the
                                SAME accounts' credentials stored in their own auth files
    resume/
      dispatch.ts               `ais resume [<session-id>] [--identity=] [--tool=] [--json]` —
                               per-cwd resumable-session tree + interactive picker + relaunch
      collect.ts pick.ts report.ts label.ts launch.ts types.ts
      claude-resume.ts codex-resume.ts grok-resume.ts kimi-resume.ts zai-resume.ts
                               per-tool session readers — kimi-resume.ts reads kimi's own
                               session_index.jsonl (+ each session's state.json for
                               label/timestamps) rather than walking the one-way-hashed
                               sessions/wd_<slug>_<hash>/ buckets — see the kimi case study.
                               zai-resume.ts reads Crush's own project-LOCAL `.crush/crush.db`
                               (bun:sqlite) via that identity's projects.json — the only tool
                               whose sessions live outside its own configDir entirely — see the
                               2026-07-18 zai/Crush addendum
      sessions/                session TREES (what spawned which agent) + normalized
                               TRANSCRIPTS behind GET /api/sessions/tree and
                               GET /api/sessions/transcript (docs/API.md carries the DTO
                               contract; scan kinds "tree"/"transcript" in server/scan-worker.ts
                               run them in the isolated scan child, 15s/4s caches). ALL reads
                               stream line-by-line via shared.ts's forEachLine/findFirstLine
                               (fileTextChunks + a real Bun.sleep(0) yield per chunk — the #63
                               lesson), never a whole-file sync read. Per-tool readers
                               claude/codex/pi/grok/kimi/crush.ts: claude subagents are
                               `<enc>/<sessionId>/subagents/**/agent-<id>.jsonl` (child id
                               "<sessionId>/<agentId>"); codex subagent/guardian threads are
                               rollout files with session_meta.parent_thread_id (user-role
                               response_items starting `<environment_context` are synthetic
                               and skipped); kimi subagents are `agents/<dir>/wire.jsonl`
                               (child id "<sessionId>/<agentDir>"; turns come from turn.prompt /
                               content.part / tool.call / tool.result wire events); crush reads
                               sessions.parent_session_id + messages.parts (JSON part array,
                               UNIX-seconds timestamps) provider-scoped like crush-resume.ts;
                               pi and grok record NO parent links (flat roots). Orphan rule
                               (tree.ts computeDepths): a child whose parent is outside the
                               `days` window keeps parentId but renders at depth 0. Identity
                               session colours live in identities/colour.ts (explicit #rgb/
                               #rrggbb on Identity.colour, validated in store.ts; every
                               consumer renders effectiveColour = explicit or a stable
                               hash(tool:name) palette pick, one shared palette so CLI,
                               server and web agree).
     web.ts                   `ais web start|stop|status|open [--port=] [--foreground]`:
                            lifecycle for server/*'s console daemon. Default spawns a
                            DETACHED child re-invoking this same entrypoint with the hidden
                            --serve-internal flag (works compiled AND dev: [Bun.main] alone
                            when self, [process.execPath, Bun.main] under the bun runtime);
                            fails fast if the child exits before its own pid appears in
                            server.json and answers a health probe, so a stale daemon
                            holding the port can never masquerade as a successful start
                            (a genuinely occupied port reports "port N already in use"
                            instead of a 10s timeout). NEVER-KILL GUARD: stop/restart
                            verify the state file's pid via /proc/<pid>/cmdline (basename
                            containing "ais" anywhere in argv + the --serve-internal
                            marker) before signalling; a stale, hand-edited or foreign
                            pid is refused loudly and left in place ("refusing to kill
                            pid N - it is not a console daemon (cmdline: ...)") so
                            lifecycle churn can never take down an unrelated process.
                            /proc-less platforms (macOS) fall back to the legacy blind
                            SIGTERM. NOTE parseArgs only reads --flag=value; "--port 1234"
                            would silently become port=true + positional "1234"
    tui.ts                   `ais tui`: ensures the console server is up (reads
                            ~/.ais/web/server.json), then execs the ratatui binary from
                            $AIS_TUI_BIN > ~/.local/bin/aistui > apps/tui/target/release/
                            aistui, passing AIS_CONSOLE_URL/AIS_CONSOLE_TOKEN via env;
                            when nothing resolves, ONE self-heal download of
                            aistui-<platform> from the matching release first
                            (shared/aistui-bin.ts), original not-found error as fallback.
                            The TUI Sessions tab reads GET /api/sessions/tree and the
                            Breakdown tab reads GET /api/usage/breakdown/series
                            (apps/tui/src/ui/sessions.rs, breakdown.rs, models.rs). The old
                            routes GET /api/sessions and GET /api/usage/breakdown were
                            removed on 3 Dec 2026; the engines behind `ais resume` and
                            `ais usage breakdown` (cli/resume, cli/usage/breakdown*.ts) stay
    herdr.ts                 `ais herdr`: plain launcher around the user's herdr binary
                            and `aistui herdr` (apps/tui/src/herdr.rs). Live mode
                            (`AIS_LIVE=1`) and `--raw` exec plain herdr directly.
                            Otherwise runs `aistui herdr` in the foreground (herdr
                            on the left, local overview panel on the right at
                            `--panel-width`, default 42). `--remote=<target>` passes
                            through to herdr and shows a local-console note;
                            `--force` overrides the `HERDR_*` nesting guard; unknown
                            flags fail with `CliUsageError`; console credentials
                            pass via env, never argv; shares `tui.ts`'s one-shot
                            `aistui` self-heal
  claude.ts            entrypoint: ToolConfig for claude, calls runWrapper
  codex.ts             entrypoint: ToolConfig for codex, calls runWrapper
  grok.ts              entrypoint: ToolConfig for grok, calls runWrapper
  kimi.ts              entrypoint: ToolConfig for kimi, calls runWrapper
  zai.ts               entrypoint: ToolConfig for zai (ZAI_CONFIG), calls runWrapper —
                       the real binary it resolves and execs is `crush`, not `zai`
  pi.ts                entrypoint: ToolConfig for Pi, isolates its complete profile with
                       PI_CODING_AGENT_DIR and calls runWrapper
  open.ts              entrypoint (darwin only): shadows `open`, redirects links to a
                       Chrome profile (see below)
  ais.ts               entrypoint: the `ais` CLI, calls cli/dispatch.ts's runCli
  shared/
    ais-home.ts             the one source of truth for every path under the
                            consolidated ~/.ais tree this project's OWN tooling
                            owns (backups, sync's local cache/staging, the
                            managed npm prefix, sync config) — see "~/.ais:
                            one consolidated root" below
    local-spend.ts          the shared Bedrock session-log readers (codex
                            rollout + claude projects JSONL, month-to-date
                            period filter, Bedrock-rate valuation): the spend
                            guard's offline estimate AND the usage report's
                            Bedrock columns read through this one
                            implementation, so the two reconcile by
                            construction (see the spend guard case study)
    local-day.ts            local calendar days as YYYY-MM-DD (localDay,
                            localMonthStartDay, localNextDay): the Cost
                            Explorer windows of the usage report and the spend
                            guard use these, never an ISO (UTC) slice of a
                            local date, which is a day off east of UTC
    migrate-ais-home.ts       self-healing, idempotent relocation of that data
                            from its old scattered locations (~/.cache/ais,
                            ~/.config/ais, ~/.local/share/ais/npm) into ~/.ais,
                            called at the top of run-wrapper.ts and cli/
                            dispatch.ts on every invocation
    pid-lock.ts             acquirePidLock(): exclusive pid+token lock file with
                            dead-pid takeover; used by sync/service.ts (sync.lock)
                            and scripts/backup.ts (~/.ais/backups.lock)
    reproducible-paths.ts     REPRODUCIBLE_JUNK_DIR_NAMES — directory names
                            with no restore/sync value (caches, clones, logs,
                            worktrees, ...), shared between SSH sync's own
                            exclude list (sync/rsync.ts) and the git-managed
                            backup's (scripts/backup.ts), so the two can't
                            silently drift apart
scripts/
  backup.ts            snapshots every real config dir into a git-only repo
                       at ~/.ais/backups/.git (work tree $HOME) and commits whatever changed
                       see "~/.ais: one consolidated root" below; optionally
                       pushes it off-host (~/.ais/config/backup.json)
  migrate.ts            one-time, interactive, moves existing dirs into identities/<name>/
                        (claude/codex only — see "Adding another wrapped tool later")
  build.ts               bun build --compile for claude/codex/grok/kimi/zai/pi/ais (+ open, darwin only)
  install.ts              backup + copy compiled binaries to ~/.local/bin
```

`image/build/release-assets.sh` checks the shared raw-image size limit and
creates the live image checksum and optional minisign signature. The live
image release workflow and verification contract are documented in
`docs/agents/release.md`.

`identities/*` and `shared/*` never import from each other in the wrong
direction: `shared/run-wrapper.ts` imports `identities/*`, never the reverse.
`cli/*` follows the same rule relative to `identities/*` — it depends on
`identities/*`, never the reverse, and adds no identity-resolution logic of
its own (every `ais identities` mutation is I/O glue in `cli/identities/*`
around `identities/store.ts`'s existing load/save/validate). This keeps the
resolution engine pure and unit-testable (see `test/`) without any
process/TTY/filesystem mocking beyond a plain `ResolveDeps` object.

## Console WebUI: Identities page

`apps/web/src/features/accounts` holds the page that replaced Identities, Limits and Auth. `model.ts` (pure join of the reads, pool
summaries), `view.ts` (filters, sort and grouping per view), `url.ts` (query schema) and `paths.ts` (detail routes, old-address
redirects) have no React import, so `test/web/accounts-model.test.ts` runs them from the root. `use-accounts.ts` runs the seven reads.
`account-card.tsx` is the one card for every view, `account-actions.tsx` its buttons and menu, `limit-parts.tsx` and `reset-credits.tsx`
the limit windows and reset credits, `pool-parts.tsx` and `views.tsx` the pool group, pool card and the three views, `detail.tsx` and
`detail-sheet.tsx` the detail routes, `refresh-context.tsx` the shared limits refresh state, `legacy-redirect.tsx` the redirect and
`pool-reset-review.tsx` the pool reset review. `dialogs/` holds the identity, login-flow and reset dialogs. Design: `console-web.md`.

## Portable host app

`apps/host/src` contains the React interface; `apps/host/src-tauri` owns the
unprivileged native commands. `apps/host/crates/core` owns image verification,
bundle handling and escrow cleanup. `apps/host/crates/helper` owns bounded
privileged operations. Read `host-app.md` before modifying these boundaries.

`src/host/adapter.ts` compiles to the platform's adjacent `ais-host-adapter`
executable. Local launches resolve it beside the app executable; configured
SSH sources still invoke `ais host --stdio` remotely.

`scripts/ci/console-image-plan.ts` decides which GHCR tags a console image run may push.
`scripts/ci/console-image-audit.ts` audits the built image (environment, user, metadata, layer files)
before any push. Both serve `.github/workflows/ais-console-image.yml` (`release.md`).
`scripts/host/affected.ts` selects checks from changed dependencies.
`check-workflows.ts` validates runner, permission and aggregate-gate policy.
`build-release.ts` assembles native packages (`--windows` cross-builds on Linux);
`windows-tests.ts` collects and runs cross-built Windows test executables; `release-assets.ts` checks
architectures, payloads, final hashes and extracted native launch.
`sign-macos.py` owns the temporary signing keychain and notarisation sequence.
`validate-tag.ts` ties a release to the checked commit on `main`.
`apps/host/packaging` documents entitlements and package limitations.
