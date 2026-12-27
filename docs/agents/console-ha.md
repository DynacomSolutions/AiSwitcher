# Highly available AIS console

Run the console UI and portable API on three nodes. Keep host operations on one private `ais-host` service until each operation has a portable source. Losing that service must affect only host operations. The existing gateway DaemonSet continues to serve agent traffic.

Task 14.531 tracks the move to three stateless console replicas and a separate service for operations that require the host.

## Current deployment and failure case

At 03:48 ICT on 6 December 2026 (20:48 GMT on 5 December), `dev/ais` had one replica.
It uses `RollingUpdate` with `maxSurge: 1` and `maxUnavailable: 0`.
Its `nodeSelector` selects the single node by hostname.
The deployment has no affinity, one disk-pressure toleration and no persistent volume claim.
It mounts exactly ten hostPath volumes.
The mounts are `~/.ais` (AIS home), `~/.claude`, `~/.codex`, `~/.grok`, `~/.kimi-code`, `~/.zai`, `~/.pi`, `~/.opencode`, `~/.bun` (cache) and `~/.ais/web-state`.

Six Linux nodes were Ready, plus one Mac virtual-kubelet node.
The nodes have no zone or region labels.
Exclude the Mac node from console placement.

On 6 December 2026, the single node was down from 03:12 to 03:28 ICT (20:12 to 20:28 GMT on 5 December).
The console stayed Pending, and the gateway DaemonSet continued to serve agent traffic.
Use this outage as the acceptance case for losing one node.

### DNS and ingress

At 03:47 ICT on 6 December 2026 (20:47 GMT on 5 December), the system resolver and a public DNS-over-HTTPS query agreed.
| Dependency | Current behaviour and HA requirement |
| --- | --- |
| DNS | The console and gateway names each have six A records, one per Linux node. The console TTL is 60 seconds. The gateway TTL is 300 seconds. If the pinned node fails, DNS still offers reachable nodes. The pod pin leaves the console with no ready backend. |
| Primary edge | The DaemonSet runs one edge pod on each of the six Linux nodes. The edge Service sets `externalTrafficPolicy: Local`. Traffic addressed to a node reaches its local edge pod and preserves the client source address. |
| Console backend | The edge routes to the backend Service by Host and HTTPRoute. A ClusterIP Service with default routing can reach any ready endpoint across the pod network. An ingress node can serve console requests even when it has no console pod. Keep the console Service settings at their defaults. Forbid `internalTrafficPolicy: Local` and `trafficDistribution: PreferClose`. |

On 6 December 2026, the orchestrator verified the live console Service.
Its type was `ClusterIP`, its `internalTrafficPolicy` was `Cluster`, and `trafficDistribution` was unset.

Round-robin DNS gives no health check, so a client that selects a failed node needs to retry a safe read at another address.
A second edge runs on four of the six Linux nodes.

## Source and route count

This inventory uses AiSwitcher main at `478b8879875fd6816d6bdda71a71704541e1f64d`. It uses the console manifests in the cluster repository under `ais/k8s/`. See the [API contract](../API.md), [console design](console-web.md) and [gateway design](gateway.md).

Count each HTTP method and route template once. Query strings, provider examples, the implicit HEAD method and alternate listeners do not add another route. The widgets listener has its own explicit health route. The inventory includes 81 routes. The API contract omits some live routes. The two removed routes, `GET /api/sessions` and `GET /api/usage/breakdown`, remain 404 and are outside the count. Exclude upstream OAuth and reset endpoints. Also exclude Kubernetes proxy URLs, gateway admin endpoints and the SPA wildcard.

### Read plane and portable API

**62 routes.** This plane includes gateway-backed writes. Five of the 62 routes are portable in code but use the interim host dispatch that PR 1 adds and PR 2 enables. **Direct** means the handler has a full result with the configured shared sources and no host home. **Change** means it currently loses data, uses host state or cannot serve the full contract without a change. All rows assume the bootstrap changes below. Even direct handlers can attempt an optional local configuration read today.

| Method and route | Current source and change |
| --- | --- |
| `GET /api/health` | Direct. Process liveness and version. |
| `GET /api/ready` | Change. Lifecycle flag in `serve.ts`. Warm the portable path and check usable shared configuration. |
| `GET /api/status` | Change. `loadAll`, registry stat, binary lookup and home paths. Return console mode, registry availability and instance uptime. Mark host-only fields unavailable or add a host status view. |
| `GET /api/processes` | Change. Gateway session and request ledgers plus Kubernetes metadata. Replace local pool attribution with shared registries. |
| `GET /api/browsers` | Direct. Gateway admin bindings. |
| `POST /api/browsers/:name/revoke` | Direct. Gateway admin revocation. |
| `GET /browser/authorize` | Change. Gateway admin and browser CSRF cookie. Replace local pool and member discovery. |
| `POST /browser/authorize` | Change. Repeat target validation against shared data before the gateway issues a binding. GET and POST must work on different replicas. |
| `GET /api/identities` | Change. Wrapped tools, Bedrock and SubQ use the gateway store in gateway mode. Gemini still uses local readers. |
| `POST /api/identities/:tool` | Direct in gateway mode. Versioned registry write. |
| `PATCH /api/identities/:tool/:name` | Direct in gateway mode. Versioned registry write. |
| `DELETE /api/identities/:tool/:name` | Direct in gateway mode. Versioned registry write. |
| `POST /api/identities/:tool/:name/directories` | Direct in gateway mode. Versioned registry write. Keep directory pattern semantics. |
| `DELETE /api/identities/:tool/:name/directories` | Direct in gateway mode. Versioned registry write. |
| `POST /api/identities/:tool/:name/aliases` | Direct in gateway mode. Versioned registry write. |
| `DELETE /api/identities/:tool/:name/aliases` | Direct in gateway mode. Versioned registry write. |
| `POST /api/identities/:tool/:name/retire` | Direct in gateway mode. Registry transition and credential tombstones. Test partial failure and concurrent login. |
| `POST /api/identities/:tool/:name/unretire` | Direct in gateway mode. Registry transition. |
| `POST /api/gateway/identities/:tool` | Direct. Gateway store. Gemini and SubQ are instances of this route. |
| `PUT /api/gateway/pools/:tool/:pool/members/:member` | Change. Versioned gateway registry edit. Dispatch to the host service for app provisioning until the single worker owns that job. |
| `GET /api/events` | Change. Use portable loaders in part 2 and shared invalidation when available. |
| `GET /api/limits` | Change. Runs the host scan even with gateway admin. The merge and account enrichment also use host state. Preserve filters, raw and refresh semantics. |
| `GET /api/pools/usage` | Change. Gateway ledger and local pool, Gemini and account readers. Replace local enrichment with shared sources. |
| `GET /api/limits/auto-reset` | Direct. Gateway admin settings. |
| `GET /api/limits/:provider/auto-reset` | Direct. Gateway admin settings. |
| `PUT /api/limits/:provider/auto-reset/:kind` | Direct. Gateway admin write for `pool`. Keep the 410 for `identity`. |
| `GET /api/limits/pools/:tool/:pool` | Direct. Gateway reset review. |
| `POST /api/limits/pools/:tool/:pool` | Direct. Gateway reset confirmation. Keep provider support and request ID rules. |
| `POST /api/limits/claude/:identity/resets/:grant` | Direct with gateway admin. Local console uses the host login and last-good limits cache. |
| `POST /api/limits/codex/:identity/resets/use` | Direct. Gateway reset with request ID. |
| `GET /api/logs/resets` | Direct. Gateway admin reset log. |
| `GET /api/gateway/usage` | Direct. Gateway admin per-app ledger. |
| `GET /api/gateway/apps` | Change. Gateway admin, local pool names and process-local app provisioning status. Dispatch to the host service until the single worker supplies status. |
| `PUT /api/gateway/apps/:name` | Direct. Gateway admin app edit. |
| `POST /api/gateway/apps/:name/revoke` | Direct. Gateway admin app revocation. |
| `GET /api/models` | Direct. Gateway admin model check. The handler fetches the gateway admin catalogue report and fills `latestCatalogueModels` in the local `createApp` closure. |
| `GET /api/models/:id` | Direct. Same catalogue and usage source. |
| `GET /api/pricing` | Change. Pricing reads `latestCatalogueModels`, so responses depend on which replica served `/api/models`. In HA, fetch the full report directly from the same gateway admin `GET /models-check` endpoint. Use injected admin settings and skip host discovery. Combine the report with shared price and usage data. Use one configured usage zone. |
| `GET /api/usage` | Change. The gateway ledger and imported history supply the figures. Registry labels and the usage zone still use local files. |
| `GET /api/usage/series` | Change. Same figures, local pool membership and local zone. Keep content-derived ETags. |
| `GET /api/usage/breakdown/series` | Change. Gateway tool rollup and revision are portable. Grouping and selector metadata need shared registries. Keep the local rollup branch for local installations. |
| `GET /api/usage/projects` | Direct with gateway admin. Database rollup. Local console reads collector output. |
| `GET /api/usage/projects/sessions` | Direct. Read a page of imported project session account slices from the gateway ledger. |
| `GET /api/sessions/gateway` | Direct. Gateway session ledger. |
| `GET /api/sessions/tree` | Direct in cluster mode. Transcript archive index. Local console can use scan workers. |
| `GET /api/sessions/transcript` | Direct in cluster mode. Archive index and encrypted object parts. Keep the existing tool normalisation rules. |
| `GET /api/transcripts/status` | Direct. Transcript index and shipper status. |
| `GET /api/transcripts/sessions` | Direct. Transcript index. |
| `GET /api/transcripts/transcript` | Direct. Transcript index and object store. |
| `GET /api/transcripts/part` | Direct. Fail-closed principal gate, transcript index and object store. |
| `GET /api/transcripts/raw` | Direct. Fail-closed principal gate, transcript index and streaming object store read. |
| `GET /api/auth` | Change. Wrapped tools load local registries, credentials and account metadata. Use store metadata and gateway renewal state. Mark host-only logins unavailable separately. |
| `GET /api/auth/refresh` | Change. Gateway renewal plus local scheduler reconciliation and pool lookup. Separate gateway results from any reported host status. |
| `GET /api/auth/refresh-attempts` | Direct. Gateway admin read of recent non-secret OAuth refresh attempts with 8-character fingerprint prefixes. |
| `POST /api/auth/zai-key` | Direct in gateway mode. Writes the gateway key row. Local console writes the Crush config. |
| `POST /api/auth/subq-key` | Change. Encrypted gateway key row. Dispatch to the host service for app provisioning until the single worker owns that job. |
| `POST /api/auth/bedrock-key` | Direct in gateway mode. Encrypted key and region row. |
| `GET /api/push` | Change. Shared VAPID and subscription state already exist. Dispatch to the host service for notifier status until the single worker supplies it. |
| `POST /api/push/subscribe` | Direct in gateway push mode. Compare-and-swap on shared subscriptions. |
| `POST /api/push/unsubscribe` | Direct in gateway push mode. Compare-and-swap on shared subscriptions. |
| `POST /api/push/test` | Direct in gateway push mode. Send once per explicit request. Do not retry at the router. |
| `POST /api/push/reset-expiry/check` | Change. Dispatch to the host notifier for the manual check. After worker cutover, queue the same job as the scheduled check. |
| `GET /api/widgets` | Direct. Static panel catalogue. |
| `GET /api/widgets/:id` | Change. Gateway usage is portable. Agents, limits, identities and pools need portable loaders. Proxy only Claude swap and spend guard panels. |
| `GET /api/widgets-health` | Direct on the separate widgets listener. Keep its narrow route and network policy. |
| `GET /metrics` | Change. Process metrics are portable. Move the local T3 favourites snapshot reader to the host scrape. |

### Portable route allowlist

These GET routes pass the console bearer guard. HEAD uses the same handlers.
A shared source failure gives HTTP 503. The console uses no host filesystem fallback.

| Route | Shared source | HA behaviour |
| --- | --- | --- |
| `GET /api/status` | Gateway store probe | Report replica mode, archive source and uptime. |
| `GET /api/processes` | Gateway session and request ledgers, registry rows and Kubernetes metadata | Count active agents and resolve their pools. |
| `GET /api/dashboard/concurrency` | Gateway concurrency series and live agent ledger | Return sweep-line peak concurrent running agents per time bucket. |
| `GET /api/browsers` | Gateway browser bindings | List redacted binding state. |
| `GET /api/identities` | Gateway registry rows and Gemini login metadata | List identities, retirement and pool membership. |
| `GET /api/events` | Gateway store and portable topic loaders | Check the store before streaming. Poll shared data on the existing intervals. |
| `GET /api/limits` | Gateway limits, registry and redacted account metadata | Keep tool and account filters and raw Claude bodies. With a tool filter, `GET /api/limits?refresh=1` makes the gateway do a fresh upstream read. The console sends a GET request. |
| `GET /api/pools/usage` | Gateway identity ledger, registry and redacted account metadata | Report current pools and both usage periods in the configured zone. |
| `GET /api/limits/auto-reset` | Gateway settings | List settings for all providers. |
| `GET /api/limits/:provider/auto-reset` | Gateway settings | List settings for one provider. |
| `GET /api/limits/pools/:tool/:pool` | Gateway pool review | Read reset eligibility for one pool. |
| `GET /api/logs/resets` | Gateway reset log | Preserve filters and cursor paging. |
| `GET /api/gateway/usage` | Gateway application ledger | Report priced gateway usage by app. |
| `GET /api/models` | Gateway model check | List catalogue reports. |
| `GET /api/models/:id` | Gateway model check | Read one catalogue report. |
| `GET /api/pricing` | Shared price snapshot, gateway catalogue and usage | Report shared prices and observed models across replicas. |
| `GET /api/usage` | Gateway usage ledger, imported history and registry rows | Use gateway costs and registry labels. |
| `GET /api/usage/series` | Gateway daily ledger, imported history, registries and shared prices | Build the cube with pool attribution and a content-derived ETag. Price counter evidence from the shared snapshot. |
| `GET /api/usage/breakdown/series` | Gateway tool rollup and registry rows | Resolve pool and identity filters. Include registry inputs in the ETag. |
| `GET /api/usage/projects` | Gateway project rollup | Report ledger costs. Return HTTP 200 with a pending state before the first rollup runs. Return HTTP 503 on a source outage. |
| `GET /api/usage/projects/sessions` | Active gateway ledger | Read imported session account slices on demand in the served project zone. |
| `GET /api/sessions/gateway` | Gateway session ledger | Apply the existing time and account filters. |
| `GET /api/sessions/tree` | Transcript archive index | Use the archive on every replica. |
| `GET /api/sessions/transcript` | Transcript archive index and object store | Keep tool normalisation and return 404 for a missing session. |
| `GET /api/transcripts/status` | Transcript archive index | Report shipper status. |
| `GET /api/transcripts/sessions` | Transcript archive index | List archived sessions. |
| `GET /api/transcripts/transcript` | Transcript archive index and object store | Read the requested generation and tail. |
| `GET /api/transcripts/part` | Transcript archive index and object store | Enforce the fail-closed principal gate and return one decrypted JSONL part. |
| `GET /api/transcripts/raw` | Transcript archive index and object store | Enforce the fail-closed principal gate and stream decrypted JSONL parts in offset order. |
| `GET /api/auth` | Gateway registry, renewal and redacted account metadata | Report stored login state. Mark host login state unavailable. |
| `GET /api/auth/refresh` | Gateway renewal and pool registry | Report gateway renewers and mark host scheduler status unavailable. |
| `GET /api/auth/refresh-attempts` | Gateway admin refresh attempts log | Return recent non-secret OAuth refresh attempts with 8-character fingerprint prefixes. |
| `GET /api/widgets` | Static panel catalogue | List panel names and links. |
| `GET /api/widgets/:id` | Portable panel loaders or private host dispatch | Dispatch only Claude swap and spend guard. |
| `GET /api/voice/config` | Gateway admin, proxy URL and T3 API config | Report voice providers, apps and T3 status. |
| `GET /api/voice/codex/voices` | Gateway admin and proxy | List Codex realtime voices or fall back to defaults. |
| `GET /api/voice/t3/environments` | T3 API | List linked T3 environments when configured. |
| `GET /api/voice/t3/projects` | T3 API | List T3 projects for the selected environment. |
| `GET /api/voice/t3/threads` | T3 API | List T3 threads for the selected environment or project. |
| `GET /api/voice/t3/threads/:id` | T3 API | Read one T3 thread and its recent messages. |
| `GET /api/voice/agents` | Shared Postgres voice agents store | List saved voice agents. Return HTTP 503 when Postgres is unconfigured or unavailable. |
| `GET /api/agents` | Shared Postgres voice agents store | List shared portable agents with optional team, tag and search filters. Return HTTP 503 when Postgres is unconfigured or unavailable. |
| `GET /api/agents/export` | Shared Postgres voice agents store | Export shared portable agents as a versioned JSON bundle. Return HTTP 503 when Postgres is unconfigured or unavailable. |
| `GET /api/agents/:id` | Shared Postgres voice agents store | Read one shared portable agent by ID or unambiguous name. Return HTTP 503 when Postgres is unconfigured or unavailable. |
| `GET /api/voice/rooms/:roomId` | Shared Postgres voice room broker | Read active voice room checkpoint, roster, monotonic sequence, and recent canonical turns. Return HTTP 503 when Postgres is unconfigured or unavailable. |
| `GET /api/voice/rooms/:roomId/archives` | Shared Postgres voice room broker | List archived voice chats for the room, newest first. Return HTTP 503 when Postgres is unconfigured or unavailable. |
| `GET /api/voice/rooms/:roomId/archives/:archiveId` | Shared Postgres voice room broker | Read one archived voice chat with its roster and turns. Return HTTP 503 when Postgres is unconfigured or unavailable. |
| `POST /api/voice/tools/invoke` | Server-side voice toolbox bridge | Validate agent toolbox grants and dispatch `higgsfield`, `local_llm`, and allowlisted `cluster_mcp` tool calls to configured endpoints. |

The following routes use their own entry point or interim host dispatch.

| Route | Source | HA behaviour |
| --- | --- | --- |
| `GET /api/health` | Process | Report liveness. |
| `GET /api/ready` | Process and gateway store | Recheck the status route and refuse new work during drain. |
| `GET /api/widgets-health` | Process | Report liveness on the widgets listener. |
| `GET /metrics` | Process | Omit the host favourites snapshot. |
| `GET /browser/authorize` | Gateway registry and pool rows | Check the console bearer and issue the form CSRF cookie. |
| `POST /browser/authorize` | Gateway registry and pairing APIs | Check the bearer and form token. Validate the target again before approval. |
| `GET /api/gateway/apps` | Host ensurer and gateway admin | Dispatch to the host owner. |
| `GET /api/push` | Host notifier and shared push rows | Dispatch to the host owner. |
| `PUT /api/gateway/pools/:tool/:pool/members/:member` | Host ensurer and gateway store | Dispatch to the host owner. |
| `POST /api/auth/subq-key` | Host ensurer and gateway store | Dispatch to the host owner. |
| `POST /api/push/reset-expiry/check` | Host notifier | Dispatch to the host owner. |

Set `AIS_CONSOLE_USAGE_ZONE` to an IANA timezone on every replica. The default is `UTC`.
Set `AIS_GATEWAY_PROXY_URL` for browser pairing. The trusted ingress supplies the console bearer on GET and POST.
The browser carries the CSRF cookie and its form value between replicas.
The gateway prices usage rows before the console reads them. The pricing page uses the shared snapshot.
Before the first snapshot, usage series shows the counter observations without a cost estimate.

### Host-bound and process-bound API

**19 routes.** The portable API rejects these requests. A legacy host read, child process or stateful manager remains necessary for the full result. Route host operations through the host owner in the canary, then switch production after acceptance.

| Method and route | Current dependency |
| --- | --- |
| `GET /api/claude-swap` | Host swap registry, credential and limits reads plus scheduler status. |
| `GET /api/spend-guard` | Host budget config, cache, scheduler and process ownership. |
| `GET /api/local-models` | Host models, runner path and connectivity cache. |
| `POST /api/gateway/apps/ensure` | Local candidate scan and token delivery. SubQ store reads are already portable. |
| `POST /api/gateway/apps/:name/rotate` | Gateway mutation plus Kubernetes Secret, legacy secrets file and Codex home delivery. |
| `POST /api/auth/kimi-refresh` | Writes the direct host grant in local mode. Gateway mode rejects it. Preserve that rejection for gateway-owned identities. |
| `POST /api/auth/refresh` | Runs the local refresher. Gateway mode rejects the operation. Do not route around that rejection. |
| `POST /api/auth/login` | Local registry and real CLI, or Gemini manager. Both own flow state in memory. |
| `GET /auth/callback` | Resolves OAuth state against the manager that started the flow. |
| `GET /api/auth/flows` | Lists both managers' local records. |
| `GET /api/auth/flows/:id` | Reads the owner process's record. |
| `POST /api/auth/flows/:id/submit` | Sends input through the owner process or exchanges Gemini OAuth code. |
| `POST /api/auth/flows/:id/cancel` | Cancels a flow in the owner process. |
| `GET /api/permissions` | Reads repository worktrees and local settings. Writes a host cache on refresh. |
| `GET /api/files/roots` | Stats the host roots and registered identity directories. |
| `GET /api/files/tree` | Lists the selected host directory. |
| `GET /api/files/file` | Reads bytes after checking the configured root. |
| `PUT /api/files/file` | Makes a pre-edit backup and replaces a host file. |
| `POST /api/files/backup` | Runs the host's Git-managed backup. |

## Host filesystem access

The paths below use the effective local home. `AIS_HOST_HOME` also translates stored host paths in `identities/match.ts`.
A registry path or DTO field can describe a remote file without opening it.

Set `AIS_HOST_HOME` to the old home prefix when the registry contains absolute paths from that home.
`credentialRowPath` uses the prefix to form store row paths without a host mount.
For an unmapped path, the Z.ai key route returns HTTP 500.
Retirement reports warnings if it cannot locate a Pi copy or form the retirement marker path.

| Mounted tree | Host operations tied to the mount |
| --- | --- |
| `~/.ais` | Shared configuration, registries and member files, usage and model caches, state, backups and local model files. |
| `~/.claude`, `~/.codex` | Registries or identity directories, auth probes, legacy sessions and Claude swaps. Codex home delivery also writes auth. |
| `~/.grok`, `~/.kimi-code` | Registries or identity directories, OAuth refresh, CLI login and legacy usage and session sources. |
| `~/.zai`, `~/.pi`, `~/.opencode` | Scoped registries and profiles. Local limits and usage read Crush, Pi and OpenCode credential and session data. |
| `~/.bun` | Bun install and package cache used by the optional host usage tool runner. No console business state. |
| `~/.ais/web-state`, mounted at `/web/state` | Server discovery, host refresh state and file backup fallback through `AIS_WEB_STATE_DIR`. Local push state can also use this directory. |

### Startup, shutdown and scheduled work

| Entry point | Reads and writes across module boundaries |
| --- | --- |
| `cli/web.ts` → `serve.ts` and `state.ts` | Checks live image policy through `shared/live-mode.ts`. `shared/exec.ts` uses home as a working directory fallback. Asset discovery checks the explicit path and checkout paths. It also checks relocated web state and `~/.ais/web/dist`. Static requests check and read the selected asset. At startup, the server generates a token. It records the PID, port and token in `server.json`. Shutdown reads and removes that file. Local CLI status, stop and TUI discovery read it. |
| `serve.ts` → `limits-warm.ts` → `widgets.ts` → `app.ts` | Runs the first limits widget read before readiness. The loader uses the same host scan, account reads and gateway merge as the JSON limits route. A timeout currently permits readiness. |
| `serve.ts` → `auth-refresh.ts` | The scheduler reads and writes `auth-refresh-state.json` in the web state directory. It reads registries through `identities/store.ts` and refresh helpers. Provider helpers read and renew Claude, Codex, Grok and Kimi credentials. The OpenCode refresher updates the Console grant in `opencode.db`. The scheduler checks ownership through the gateway renewal admin endpoint. It excludes gateway-owned logins. A failed ownership check stops refresh for those tools. Manual status reconciliation can read or mutate the same host state. |
| `serve.ts` → `spend-guard.ts` | Reads `~/.ais/config/spend-guard.json`, provider mappings and cached account state through `src/spend/`. Updates `~/.ais/cache/spend-guard.json`. `processes.ts` reads local procfs for the breach action. The console agent count uses a different path. |
| `serve.ts` → `identities/pool/scheduler.ts` and adapters | Reads local pool registries, member limits and credentials. Swaps the active credential copy and writes registry active state and per-tool swap ledgers under `~/.ais/state/`. `claude-swap-auto.ts` exposes scheduler status. CLI and launch-time swaps also exist. |
| `serve.ts` → `gateway-ensure.ts` | Runs at start, every ten minutes and after relevant writes. `defaultCandidates` reads local wrapped registries and member grants and revocation markers. Gemini reads its local registry views and member files. `cli/gateway/apps.ts` and `kube-secret.ts` handle provisioning and delivery. Delivery can write legacy secrets and Codex homes. The SubQ gateway branch reads DB rows. |
| `serve.ts` → `gemini-registry-migrate.ts` | Checks Gemini logins and writes the gateway registry with a version check. See the startup gate for `registry_migration_pending` and the operator step. |
| `serve.ts` → `workers.ts` → `cli/usage/` | `warmUsageCaches` queues stale breakdown markers even in external collector mode. Internal mode also schedules snapshot, breakdown and rollup workers. A separate collector polls transcript databases and creates `~/.ais/cache/usage/collector.external`. |
| `serve.ts` → `identities/model-price-source.ts` | Hydrates and replaces `~/.ais/cache/model-prices.json` or the explicit cache path. Refreshes on an interval. Publish one validated snapshot for portable readers. |
| `serve.ts` → `reset-expiry-push.ts`, `web-push.ts`, `push-state.ts` | Expiry ticks call the host limits scan when subscriptions exist. The pool tick uses gateway review. Local mode uses `push-vapid.json`, `push-subscriptions.json`, `reset-expiry-push.json` and `pool-threshold-push.json` under the push or web state directory. Gateway mode uses encrypted store rows. Explicit file paths force local mode. |
| `serve.ts` → `browser-authorize.ts`, `sessions-db/source.ts` | Browser start-up configuration can read the legacy secrets file before injected values. For local consoles, session source announcement probes the database in auto mode when the reader settings are complete. Cluster session routes use the transcript archive path in `sessions-store.ts`. |

### Request paths and files

| Area | Reads and writes across module boundaries |
| --- | --- |
| Registry reads and edits | Registry handlers live in `app.ts`, `registries.ts`, `gateway-registry.ts` and `gateway-identities.ts`. Use `cli/identities/resolve-tool.ts` and `identities/store.ts` to read tool `identities.json` files. Local edits use `identities/actions`, retirement, tombstones and provider credential helpers. They change registries and, where required, create or retire identity directories and credential material. Gateway mode uses encrypted rows and versions. `GATEWAY_ONLY_READERS` still includes local Gemini reads. Gemini, SubQ and Bedrock legacy registries and member copies are under `~/.ais`. |
| Auth status and writes | `auth.ts`, `subq-auth.ts`, `gateway-renewal.ts` and `gemini-login.ts` enumerate registries, credential files, member mirrors and revocation markers. `identities/credential-paths.ts`, `gateway-routed.ts`, `gateway-members.ts` and `account-info.ts` supply path and account reads. Local Z.ai writes use `identities/zai-auth.ts`. Gateway key routes use store rows. |
| Auth file families | Claude reads `.credentials.json` and `.claude.json`. Codex reads `auth.json`. Grok probes `credentials.json`, `auth.json` and `auth.toml`. Kimi reads `credentials/kimi-code.json`. Pi reads `auth.json`. Z.ai reads its Crush config. OpenCode reads scoped `auth.json` and account data from `opencode.db`. These paths are relative to the configured tool identity root, including the seven mounted provider trees where those roots reside. |
| Login | `auth.ts`, `login-flows.ts`, `login-specs.ts`, `gateway-login.ts`, `gemini-login.ts` and `oauth-callback.ts` resolve registry entries and real binaries. The CLI manager reads or prepares identity config and tracks credential fingerprints. It writes staging and promotion files. It sends grants and markers through gateway host sync. Direct mode can run terminal handoff. Gemini checks the previous grant and uses the member store to read and persist the replacement. Status, submit, callback and cancel depend on the owner process. |
| Limits and resets | `app.ts` → `workers.ts`, `scan-worker.ts`, `expensive.ts` → `cli/limits/collect.ts` and provider fetchers. Reads registries, account files, live credentials and last-good limits. Provider paths can renew grants and replace caches. Claude writes last-good, lock and failure files under `~/.ais/cache/claude-limits/`. Grok can read `logs/unified.jsonl`. `gateway-limits.ts` merges using local `loadAll`. `claude-resets.ts` uses a local OAuth token and updates the Claude cache when gateway admin is absent. Codex reset and pool review use the gateway. |
| Usage, projects and breakdown | `gateway-usage.ts` uses local registry labels and the native Tokscale zone config even with ledger data. `pools-usage.ts`, app grouping, agents, browser targets and widget loaders use registry, member and account reads. Local mode calls `cli/usage/run.ts`, `snapshot.ts`, `breakdown-snapshot.ts`, `breakdown-daily.ts`, `breakdown.ts` and `projects.ts`. They read provider session files and databases. The AIS usage cache holds `snapshot.json`, `projects.json` and native batches. It also holds request markers, rollup shards, revisions and status files. Native Tokscale can use its own config and database. Optional `bunx` paths use the configured Bun cache under `~/.bun` in the current manifest. |
| Sessions | `scan-worker.ts` calls `cli/resume/collect.ts` and `cli/sessions/` to resolve local identities and read tool JSONL, session directories or databases. `sessions-db/read.ts` can compare archive and host reads in auto mode via `compare.ts` and `compare-host.ts`. Cluster request handlers in `sessions-store.ts` and `transcripts/routes.ts` take the archive path. The source enum for scan workers is a separate switch. |
| Local models, status and metrics | `shared/local-models.ts` searches `~/.ais/models` and configured model roots. `shared/connectivity.ts` reads and writes `~/.ais/cache/online.json`. Status uses `shared/resolve-binary.ts` and checks registry paths. Metrics read T3 favourites snapshot files. |
| Files, backups and permissions | `files.ts` reads registry roots, dot directories and the AIS root. It checks lexical and real paths on each access. It writes the previous bytes to `file-backups/` under web state. It writes the replacement to a temporary sibling file and renames it. `scripts/backup.ts` reads AIS backup configuration and selected tool files and writes the backup Git repo and lock. `permissions.ts` reads settings in worktrees and identity folders and replaces `~/.ais/state/permissions-cache.json`. |
| Configuration and gateway delivery | `gateway-apps.ts` and `browser-bindings.ts` use `cli/gateway/secrets-file.ts` for optional local discovery. `gateway-registry.ts` and login delivery use `gateway/host-sync.ts` for store settings. Gateway app rotation and ensure can write the legacy secrets file and Codex home auth. Require explicit bindings in cluster mode. |
| Guard and pod metadata | `guard.ts` uses procfs for the local same-UID exception. `agent-pods.ts` can read projected Kubernetes service account files for metadata API access. Keep the latter as a projected volume. |

The pure DTO, series, metrics, lifecycle, parser and response helpers add no host file operations. In particular, archive parts, ledger rollups, reset settings and browser bindings come through their database, object store or admin clients. Their downstream configuration reads are covered above.

## Portable replica design

Make console mode explicit. In HA mode use a pod-local home, packaged static assets and a writable private scratch directory if needed. Skip local registry and secret discovery, host scanners, PID state and the local working-directory fallback. Keep local CLI discovery and same-UID access in local mode. Use a non-root identity and a read-only container filesystem outside scratch.

### Registries and shared state

- Use one typed registry reader backed by gateway store rows. Keep aliases, tombstones, retirement and pool membership rules.
- Use this reader in status, limits, usage, app labels, agents, widgets, authentication and browser target selection.
- Read Gemini membership and renewal state from the store. Read account display fields through a redacted metadata contract. Keep raw credentials out of responses.
- Treat missing rows and failed reads separately. Return a scoped unavailable status if an authoritative read fails. Never fall back to a host mirror in HA mode.
- Set one usage timezone in deployment configuration or use the rollup revision's zone. Remove the Tokscale config read in HA mode.
- Keep the existing registry compare-and-swap. For retirement and login, use a generation check and an idempotent transition with credential cleanup on retry.
- Use the existing encrypted push rows for VAPID, subscriptions, stages and episodes.
- Today, `gatewayModeActive` returns false when store settings are missing. Identity mutations then edit the local registry, and `POST /api/auth/zai-key` writes the local Crush config.
- Refuse to start HA mode without explicit gateway store settings. Return 503 on writes if the settings become unavailable at runtime. Disable local fallbacks on every HA write path.

### Console authentication

`AIS_CONSOLE_HA=1` enables portable mode. The default is the local console.
Set `AIS_GATEWAY_ADMIN_URL`, `AIS_GATEWAY_ADMIN_TOKEN` and `AIS_GATEWAY_STORE_KEY` explicitly.
Set `AIS_CONSOLE_TOKEN` to the token that ingress injects.
During rotation, set `AIS_CONSOLE_PREVIOUS_TOKEN` to accept the preceding version.
Use at least 32 characters for each token.
The portable readiness probe renders the authenticated status response and checks a read from the gateway store.
During development of the portable API, a route is available only after its shared data sources are connected.
Keep HA disabled in production until the portable API and canary checks are complete.
The pricing snapshot change in PR 1332 must add `GET /api/pricing` to the `consoleHaRoute` allowlist.
Part 2 of the console code changes must add its hostless readers to the same allowlist.

The API guard first checks the Host header. It then accepts a valid bearer, a same-UID loopback peer or an allowed virtual host (`vhostOk`).
A reverse proxy with a Host in `AIS_WEB_ALLOWED_HOSTS` can use that last check for access.
A shared secret changes no access checks unless HA mode sets `requireBearerToken` and the trusted ingress injects the bearer.

Use one versioned console bearer secret from Cloudwarden. Inject it read-only into the replicas and trusted ingress. Keep the existing ingress authentication. Strip caller-supplied internal credentials before injecting the bearer.
Keep the Host check and require `X-AIS-Console: 1` on API writes.
Keep console, internal service, gateway admin and store credentials separate.
Require at least 32 characters in `AIS_CONSOLE_TOKEN` at HA startup.
Accept the current and previous console token during rotation. Deploy both versions to all verifiers before issuers switch. Remove the previous version after client migration.

These routes run outside the normal API guard in HA mode.

- `/api/health` reports process liveness. Live images apply the console guard.
- `/metrics` serves process metrics and skips the host favourites snapshot.
- `/api/ready` checks the shared store through the portable status route. During drain it returns HTTP 503 with `draining: true` while accepted requests finish.
- `/auth/callback` checks Host and the OAuth state parameter. The portable process has no local flow owner to complete sign-in.
- `/browser/authorize` uses the console bearer guard and the pairing form CSRF check.
- The SPA wildcard serves configured image assets and the shell for browser routes outside the API.

Restrict probes and metrics to their required network paths. Preserve the separate widgets listener policy.

Today, `serve.ts` generates a token at each boot and uses `state.ts` to write it to `server.json` in managed mode.
Keep `server.json` and the per-boot token for local console discovery. HA replicas use the shared token and write no shared PID or bearer files.
The readers in `cli/web.ts`, `cli/tui.ts`, `cli/herdr.ts` and `apps/tui` need a documented way to reach HA with the shared bearer.
The Rust TUI already accepts `AIS_CONSOLE_TOKEN` and `AIS_CONSOLE_URL` for a direct connection.
Keep the local console and its discovery file as the fallback for clients without an HA connection.
Test the browser, TUI and widgets on the canary before switching. Keep the old credential path on the rollback backend.

### Login and host requests

Use one allowlisted dispatch table with method and path, plus widget panel ID where necessary. Validate the console request before dispatch. Access `ais-host` through a private ClusterIP with an ingress NetworkPolicy. Enforce service authentication and the mutation guard on the host service. Forward only required headers. Pass through the host response body when the host returns HTTP 503.
For a read that loses its connection or times out, return HTTP 503 with code `host_unavailable`.
For a dispatched write that loses its connection or times out, return HTTP 504 with code `outcome_unknown`.

Verify uncertain host results before retrying. Keep portable readiness green during a host outage.

PR 1 implements host dispatch and leaves it disabled by default.
Set `AIS_CONSOLE_HOST_DISPATCH=1` and `AIS_CONSOLE_HOST_URL` on the canary to enable it.
Set `AIS_CONSOLE_HOST_URL` and `AIS_CONSOLE_HOST_TOKEN` on the host service as well.
The host accepts this bearer on the five interim routes and two widget panels. It checks the mutation header on writes.
PR 2 enables it on the canary after staging the private host service.
This includes the two provisioning writes and the three status or check requests marked in the portable inventory.
The pool member and SubQ key writes currently call `deps.gatewayEnsure?.trigger`. Without an ensurer, that call does nothing.
The push status and manual check need the reset notifier. The app list needs the ensurer status.
Keep these requests with their host owner until the single worker takes over.
Return 503 if the host owner is unavailable before dispatch. The host must accept the provisioning trigger before it returns success for either write.

Initially send login start, callback, flow list, status, submit and cancel to the same host manager. Preserve the external callback URL. The Codex loopback callback replay must reach the process that owns the flow. Start new flows on one owner during cutover. Let old flows finish or offer an explicit restart before the old owner stops. A process loss interrupts a CLI PTY flow. Give the user a restart action and an explicit terminal status.

Later use a fenced login worker and shared flow metadata with expiry, owner, phase and result. Store Gemini state and verifier encrypted with a short TTL. Claim each callback or code exchange once. Keep CLI stdin, PTY and vendor files on the owner worker. Use a private job directory and a pinned real CLI. Revoke the claim on cancellation and check the generation before grant promotion. A worker lease lets another worker mark a lost PTY flow failed. It cannot transfer a live PTY.

Keep file backups with the host file owner. Serialise edits per canonical path. Compare the client revision before taking the backup. Keep the backup and replacement in the same owner's control. Preserve the Git backup lock and verify a recovery from the pre-edit copy.

### Caches, events and singleton work

Keep bounded read caches per replica. These include widgets, usage series, model and pricing data, archive parts and event responses. Cache keys must contain the relevant query, registry or rollup revision and configured zone. Apply per-key single-flight and bounded upstream concurrency. Size the PostgreSQL pools for three replicas plus surge. Avoid multiplying provider refresh calls by the number of views or replicas.

Pricing stores one snapshot in the gateway store at `console/pricing/snapshot-v1.json`.
Each snapshot records the catalogue report time, the price fetch time, and the usage cut-off and zone.
After 60 seconds, the next request can claim the refresh with a compare-and-swap.
The gateway store version prevents a replica with an expired lease from replacing a newer snapshot.
The catalogue and usage refresh together. The price table refreshes daily and keeps its last valid rates on failure.
Pricing gives the request ten seconds, including store reads and writes. Source reads have an eight-second limit.
With a saved snapshot, the console serves it while the lease owner refreshes in the background.
An empty catalogue or failed provider entry or stage causes the refresh to fail.
The console keeps the last snapshot, marks it stale, and retries on demand after five seconds.
The stale age measures time since the catalogue report.
A replica treats a corrupt row as missing and uses its store version to claim a refresh.
Set the same `AIS_CONSOLE_USAGE_ZONE` on all replicas. The default is UTC.
Set `AIS_CONSOLE_HA` before process start. It applies to the whole process and must stay fixed for its lifetime.
HA skips the price-cache probe at import. Usage uses ledger prices and the shared snapshot. The local console uses its price cache.

`ConsoleEvents.invalidate()` clears caches and notifies listeners in its own process.
When a mutation on replica A changes shared data, clients on replica B see it at B's next successful poll.
Normal limits and usage poll intervals range from 45 to 120 seconds. The auto-reset topic polls every 10 seconds.
PR 1 accepts this delay. PR 3 publishes a shared revision after each committed mutation and polls those revisions with jitter.
If PR 3 uses PostgreSQL notifications to reduce latency, use the session route for the listener and keep polling to detect missed notifications.

Each SSE connection has one owner. On reconnect to any ready replica, send a fresh snapshot or invalidate all topics.
Use persisted event IDs only if the contract promises replay. Cap output queues and close streams on drain so clients can reconnect.

#### Required startup gate

Before moving any route, deploy an HA mode gate that skips all eight boot-time starters below on portable replicas.
Skip their initialisation, state hydration, migration and timers. Keep each host job with its designated owner.
The existing opt-outs describe current behaviour. The HA mode gate applies even if the operator omits them.

| Starter in `serve.ts` | Current opt-out | Owner in HA |
| --- | --- | --- |
| `AuthRefreshScheduler` | `AIS_AUTH_REFRESH_INTERVAL_MS=0` stops scheduling. Boot still calls `hydrate()`. | The gateway renews gateway-owned grants. Keep one host owner for direct grants. Fence any future failover on credential generation. |
| `SpendGuardScheduler` | `AIS_SPEND_GUARD=0` | The owning host keeps its scheduler and process access. |
| `PoolSwapScheduler` | `AIS_CLAUDE_SWAP=0` for Claude, `AIS_POOL_SWAP_<TOOL>=0` for other tools | Keep host swaps on the owning host. Fence any later failover against CLI and launch-time swaps. |
| `ResetExpiryNotifier` | `AIS_RESET_PUSH=0` | Keep the host notifier in PR 1. PR 3 moves checks and delivery to one worker. Use gateway limits and a durable delivery record. |
| `migrateGeminiRegistry` | No dedicated opt-out | Run in a versioned migration job. Preserve compare-and-swap and prove safe reruns. |
| `startModelPriceRefresh` | `AIS_MODEL_PRICES=off` disables the current price source. | Publish one validated price snapshot for portable readers. |
| `warmUsageCaches` | `AIS_USAGE_COLLECTOR_MODE=external` stops the sampler. Boot still queues stale breakdown markers. | Keep the collector under its existing supervisor. Disable sampler and marker writes on portable replicas. |
| `gatewayEnsure.start` | No dedicated opt-out | Keep one host ensurer in PR 1. Move to a single worker with a durable delivery record after Plan M. |

In HA mode, a Gemini add returns 503 `registry_migration_pending` if the store has a Gemini login but no Gemini registry row.
The store records each Gemini pool member as a login. If there are no Gemini logins, the first add creates the registry row.
To clear `registry_migration_pending`, start `ais web` on the registry host with `AIS_CONSOLE_HA=0` and the same gateway store settings.
Startup runs the migration. Retry the HA add after the migration creates the row.

Three ensurers each scan and attempt provisioning at boot and every ten minutes. Their queues and delivery state are process-local.
Three current limits warm-ups each run the host limits scan and gateway merge. Replace them with bounded, portable readiness checks.
With SSE clients on all three replicas, `ConsoleEvents` polls once per replica and can triple upstream reads.
Use portable loaders and bound their concurrency. Remove the old host scans before enabling these polls on the portable tier.

#### Worker ownership

Reuse the session advisory lock in `src/gateway/pg-leader.ts` with a distinct lock key per console job.
The existing lock elects one active owner and releases ownership when its session ends. Parameterise the lock key for console jobs.
`src/gateway/pg-refresh-backend.ts` also uses `pg_try_advisory_lock` to guard refresh work.
`src/gateway/projects-rollup-pg.ts` uses `pg_try_advisory_xact_lock` for work that fits in one transaction.
Use `AIS_GATEWAY_SESSION_DATABASE_URL` for worker election and the transaction route for short state updates.

Decision (7 Dec 2026, PR 1372): the console job slice uses a TTL lease row (`gateway_console_jobs`) instead of the session advisory lock. Reasons:
- A console replica with no database session (HTTP admin only) can hold a lease. An advisory lock needs a session on the session route.
- The lease is visible in a table: holder, fencing generation, expiry, mode and last run. An operator can read it with `GET /console-jobs`.
- The fencing generation lets the gateway refuse a late write of a stale holder. An advisory lock has no such token.
- The gateway and the old console pod share one lease per job while a job moves.
The cost: a crashed holder keeps its lease until the TTL ends, where an advisory lock ends with the session. The TTL is 60 s with a heartbeat every 15 s. This bounds the gap at 60 s and survives one missed heartbeat. A run signal aborts at 45 s without a confirmed renewal (a body can ignore the abort; see `console-web.md`, "Console jobs in the gateway"). The old maximum of 10 minutes is gone (maximum 120 s).
Jobs that fork a token or act twice fail CLOSED when the lease cannot be confirmed. Idempotent jobs fail open.

On connection loss, stop new work and cancel work that can still stop.
Use version checks on durable changes so a stale worker cannot commit them.
Claim each notification by subscription, grant and stage before sending. Record the outcome after sending.
A crash after provider acceptance can duplicate delivery. Use stable notification tags, bound retries and reconcile uncertain provider outcomes.
Keep app creation atomic and record delivery success separately.

### Plan M

Plan M (task 21.544) moves gateway app tokens to the gateway database and `mcpOAuth` to Cloudwarden. The current node files are interim copies. Producer and consumer cutover must precede removal of those copies. Use the credential store for gateway-owned vendor grants and the ledger or archive for history. Retire Codex home and legacy secrets delivery after consumer verification. This removes the host dependency from app ensure and rotation once delivery uses only shared services. It also lets a worker run supported logins with private scratch. Plan M does not move arbitrary file editing, Git backups, process control, local model discovery or host permissions into the database. Keep those operations on the host service or retire them with owner approval.

## Rollout and cluster manifest changes

The cluster uses Kustomize under `ais/k8s/`. Make the following changes in the cluster repository in one rollout PR after the required console image is available.

1. Release PR 1 with the HA startup gate and host dispatch disabled by default. PR 2 changes the production routes after the canary passes.
2. In PR 2, stage `console-host-service.yaml` against the existing pod after it can verify internal requests. Keep the host mounts there. When you replace this backend, stop the previous host writer before starting its replacement.
3. Add `console-ha-deployment.yaml` and `console-ha-service.yaml` with unique selectors. Pin the image in `kustomization.yaml` through the existing release process. Keep the canary image pin independent of the old deployment.
4. Use required node affinity to select Linux nodes and exclude the Mac virtual-kubelet node. Set `topologySpreadConstraints` with `topologyKey: kubernetes.io/hostname`, `maxSkew: 1` and `whenUnsatisfiable: DoNotSchedule`. Spread three replicas across the eligible Linux nodes. Verify capacity for a surge pod. Set `RollingUpdate`, `maxUnavailable: 0`, `maxSurge: 1` and `minReadySeconds`.
5. Remove the node pin and all ten hostPath volumes from HA. Remove the host Bun cache and host scan settings. Keep the `AIS_HOST_HOME` prefix if stored registry paths need it. Set portable mode, an image asset path and explicit shared configuration. Keep gateway admin, store and archive access, including object and encryption credentials. Inject the versioned console secret. Keep the widgets port and links. Add a private `emptyDir` only if scratch requires it.
6. Update `rbac.yaml`, `headlamp-rbac.yaml` and NetworkPolicy. Give HA only the agent metadata list permission. Check existing service account bindings outside the AIS Kustomization. Keep delivery privileges with the host owner. Allow only the HA identity and required monitoring to access the host service. Move widgets proxy access with the widgets endpoint.
7. Add a PodDisruptionBudget for the HA selector with `minAvailable: 2`. Confirm that a node drain leaves two ready endpoints. Include the new manifests in `kustomization.yaml`.
8. Set startup, readiness and liveness probes. Use `/api/ready` for readiness and validate portable bootstrap there. Keep liveness independent of database and host availability. Stage a private canary in `httproutes.yaml`. Enable host dispatch on the canary after the private host service is ready. Test the SPA, an authenticated portable API call and widgets through their client paths.
9. Verify that the gate skips all eight starters on all three replicas. Check interim owner dispatch and three Ready endpoints on distinct Linux nodes. Pass these checks before switching any console or dashboard route. Keep gateway routes on their existing backend.
10. Keep the old console service as the rollback backend until acceptance. Restore its route weights or backend references on rollback. Keep images and schemas compatible across deployments. Retain one host owner for files and logins.
11. Scrape HA by pod or endpoint. Keep host metrics on the host scrape. Update readiness and outage alerts before removing the old scrape target. Verify continuous collection in VictoriaMetrics.
12. In the cluster rollout PR, disable router retries for writes. Verify one dispatch per write during a drain response or connection failure.

On SIGTERM, fail readiness, stop new work and close SSE streams. Let accepted requests and response bodies finish.
Use the lifecycle tracking in `serve.ts` and `lifecycle.ts`.
Set termination grace longer than the longest allowed request plus endpoint removal time. Remove ingress endpoints when the pod starts to drain.

The listener returns HTTP 503 with `{ok: false, draining: true}` before it dispatches a new request during drain.
Retry safe reads at the router if an endpoint vanishes or reports drain before sending response headers.
Disable router retries for all writes, including drain 503 responses and connection failures.
If a connection breaks after dispatch, verify the outcome before attempting the write again.
A node failure can break an open connection. Keep the service available so clients can reconnect.

## Acceptance evidence

- In PR 1 integration tests, verify that host dispatch defaults to off. Enable it against a test host service and verify dispatch.
- In PR 2, stage the private host service and verify dispatch through the canary before switching production routes.
- Run the image with an empty private home and without hostPath mounts or a local CLI. Deny writes outside scratch. Check all portable routes against contract fixtures.
- Trace filesystem opens and child processes during boot, representative requests and SIGTERM. Verify that all eight starters stay off. Verify that boot and requests use no host paths, state files, scanner children or collector markers.
- Compare gateway rows, labels, limits, history, pools, archive and widget output before switching. Exercise no data, dependency errors and stale metadata.
- Route one bearer to every replica. Exercise rotation, rejected Hosts, missing mutation headers and the separate widgets allowlist.
- Send concurrent registry writes to different replicas. Verify compare-and-swap and a single retirement or login promotion.
- Start HA without store settings and verify that startup fails. Remove the host owner and verify that provisioning writes return 503 without editing the store.
- Verify that pricing fetches the full admin catalogue without a prior `/api/models` request or a host read. Verify that all replicas return the same `models` and `unpricedCount` for the same inputs.
- Open SSE on each replica. Mutate through another. Verify that PR 1 detects the change on the next successful poll. Verify revision propagation in PR 3.
- Delete an SSE client's replica. Verify that the client reconnects to another replica and gets a current snapshot.
- Send a slow authenticated read through the client route. Drain its pod with SIGTERM and verify that the accepted response finishes. Force a pod loss and verify read retry. Verify that the router sends each write once when it receives a drain 503 or loses the connection.
- In the chart PR, check the current and rendered console Service policies. Verify that the HA Service keeps the default cross-node routing policy.
- Send a live canary request to ingress on a healthy node without a console pod. Record an HTTP 200 from a console pod on another node before cutover.
- Reproduce the single-node outage in the canary under read load. Show three distinct nodes before the fault and two ready endpoints during it. Confirm console, widgets and gateway traffic, and check alerts.
- Stop the host service in the test. Verify scoped 503 and 504 errors and continued portable traffic. Restore the service and verify writes, backup recovery and a complete login.
- Kill a leased worker at each claim, side-effect and commit boundary. Verify bounded takeover, stale-owner rejection and the provider reconciliation rules.
- Save rendered manifests, pod placement, EndpointSlice changes, request and reconnect results, and metrics covering the cutover. Compare the pre-cutover and post-cutover error rates.

## Phased PRs

Each row is one PR. Sizes are engineering estimates, excluding review and release wait.

| PR | Size | Scope and acceptance |
| --- | --- | --- |
| **1. Hostless console read plane** | L, 3 to 5 days | Add the HA startup gate, required shared bearer, portable readiness and interim host dispatch. Leave dispatch off by default. Use the shared registry for labels and pool metadata. Connect gateway limits, usage and auth sources. Verify empty-home startup and three replicas in integration tests. |
| 2. First HA rollout | M, 1 to 2 days | Add cluster manifests, probes, private host service, safeguards and metrics. Enable dispatch on the canary after the host service is ready. Verify the gate and owner dispatch on three Ready nodes. Run the canary and failure tests before switching routes. |
| 3. Shared console jobs and revisions | M, 2 to 3 days | Publish mutation revisions and lease the notification jobs. Verify that replicas see the same update and worker failover preserves job state. Keep polling as the recovery path for missed updates. |
| 4. Store-backed app delivery | L, 3 to 5 days | After Plan M consumer migration, move ensure and rotation delivery to the shared stores. Prove retryable delivery and remove the host token-copy paths. |
| 5. Portable login worker | L, 3 to 5 days | Move supported login flows to a scoped worker. Test callback ownership, cancellation, loss and restart. Keep remaining host-specific flows on the host service. |
