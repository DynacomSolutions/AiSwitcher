# Highly available AIS console

Run the console UI and portable API on three nodes. Keep host operations on one private `ais-host` service until each operation has a portable source. Losing that service must affect only host operations. The existing gateway DaemonSet continues to serve agent traffic. The current `dev/ais` deployment has one replica and ten hostPath volumes.

## Source and route count

This inventory uses AiSwitcher main at `478b8879875fd6816d6bdda71a71704541e1f64d`. It uses the console manifests in the cluster repository under `ais/k8s/`. See the [API contract](../API.md), [console design](console-web.md) and [gateway design](gateway.md).

Count each HTTP method and route template once. Query strings, provider examples, the implicit HEAD method and alternate listeners do not add another route. The widgets listener has its own explicit health route. The list includes live console routes missing from the contract. The two removed routes, `GET /api/sessions` and `GET /api/usage/breakdown`, remain 404 and are outside the count. The upstream OAuth and reset endpoints, Kubernetes proxy URLs, gateway admin endpoints and SPA wildcard are also outside the count.

### Read plane and portable API

**62 routes.** The API contract documents 54 of these. This plane includes gateway-backed writes. **Direct** means the handler has a full result with the configured shared sources and no host home. **Change** means it currently loses data, uses host state or cannot serve the full contract without a change. All rows assume the bootstrap changes below. Even direct handlers can attempt an optional local configuration read today.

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
| `PUT /api/gateway/pools/:tool/:pool/members/:member` | Direct. Versioned gateway registry edit. Send app provisioning to a single worker. |
| `GET /api/events` | Change. The limits, pool and usage loaders still access host state. Use portable loaders and shared invalidation. |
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
| `GET /api/gateway/apps` | Change. Gateway admin, local pool names and process-local app provisioning status. |
| `PUT /api/gateway/apps/:name` | Direct. Gateway admin app edit. |
| `POST /api/gateway/apps/:name/revoke` | Direct. Gateway admin app revocation. |
| `GET /api/models` | Direct. Gateway admin model check. Feeds the recent catalogue observations in the local price cache. |
| `GET /api/models/:id` | Direct. Same catalogue and usage source. |
| `GET /api/pricing` | Change. Gateway observations and price data. Replace the host price cache with memory or private ephemeral storage. Use one configured usage zone. |
| `GET /api/usage` | Change. The gateway ledger and imported history supply the figures. Registry labels and the usage zone still use local files. |
| `GET /api/usage/series` | Change. Same figures, local pool membership and local zone. Keep content-derived ETags. |
| `GET /api/usage/breakdown/series` | Change. Gateway tool rollup and revision are portable. Grouping and selector metadata need shared registries. Keep the local rollup branch for local installations. |
| `GET /api/usage/projects` | Direct with gateway admin. Database rollup. Local console reads collector output. |
| `GET /api/sessions/gateway` | Direct. Gateway session ledger. |
| `GET /api/sessions/tree` | Direct in cluster mode. Transcript archive index. Local console can use scan workers. |
| `GET /api/sessions/transcript` | Direct in cluster mode. Archive index and encrypted object parts. Keep the existing tool normalisation rules. |
| `GET /api/transcripts/status` | Direct. Transcript index and shipper status. |
| `GET /api/transcripts/sessions` | Direct. Transcript index. |
| `GET /api/transcripts/transcript` | Direct. Transcript index and object store. |
| `GET /api/auth` | Change. Wrapped tools load local registries, credentials and account metadata. Use store metadata and gateway renewal state. Mark host-only logins unavailable separately. |
| `GET /api/auth/refresh` | Change. Gateway renewal plus local scheduler reconciliation and pool lookup. Separate gateway results from any reported host status. |
| `POST /api/auth/zai-key` | Direct in gateway mode. Writes the gateway key row. Local console writes the Crush config. |
| `POST /api/auth/subq-key` | Direct in gateway mode. Encrypted gateway key row. Queue app provisioning. |
| `POST /api/auth/bedrock-key` | Direct in gateway mode. Encrypted key and region row. |
| `GET /api/push` | Change. Shared VAPID and subscription state already exist. Read job status from the shared job record. |
| `POST /api/push/subscribe` | Direct in gateway push mode. Compare-and-swap on shared subscriptions. |
| `POST /api/push/unsubscribe` | Direct in gateway push mode. Compare-and-swap on shared subscriptions. |
| `POST /api/push/test` | Direct in gateway push mode. Send once per explicit request. Do not retry at the router. |
| `POST /api/push/reset-expiry/check` | Change. Uses the host limits scan and local scheduler. Queue the same leased job as the scheduled check. |
| `GET /api/widgets` | Direct. Static panel catalogue. |
| `GET /api/widgets/:id` | Change. Gateway usage is portable. Agents, limits, identities and pools need portable loaders. Proxy only Claude swap and spend guard panels. |
| `GET /api/widgets-health` | Direct on the separate widgets listener. Keep its narrow route and network policy. |
| `GET /metrics` | Change. Process metrics are portable. Move the local T3 favourites snapshot reader to the host scrape. |

### Host-bound and process-bound API

**19 routes.** The API contract documents 18 of these. Route these requests to `ais-host` in the first release. A legacy host read, child process or stateful manager remains necessary for the full result.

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

The paths below use the effective local home. `AIS_HOST_HOME` also translates stored host paths in `identities/match.ts`. A registry path or DTO field can describe a remote file without opening it. Keep this distinction in HA mode.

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
| `cli/web.ts` → `serve.ts` and `state.ts` | Checks live image policy through `shared/live-mode.ts`. `shared/exec.ts` uses home as a working directory fallback. Dist discovery stats the explicit path, checkout paths, relocated web state and `~/.ais/web/dist`. Static requests stat and read the selected asset. Boot generates a token and writes PID, port and token to `server.json`. Shutdown reads and removes that file. Local CLI status, stop and TUI discovery read it. |
| `serve.ts` → `limits-warm.ts` → `widgets.ts` → `app.ts` | Runs the first limits widget read before readiness. The loader uses the same host scan, account reads and gateway merge as the JSON limits route. A timeout currently permits readiness. |
| `serve.ts` → `auth-refresh.ts` | Hydrates and writes `auth-refresh-state.json` in the web state directory. Reads registries through `identities/store.ts` and refresh helpers. Reads and renews Claude, Codex, Grok and Kimi credentials through the provider helpers. The OpenCode refresher also reads and updates the Console grant in `opencode.db`. Reads store ownership through the gateway renewal admin endpoint and excludes those logins. A failed ownership check stops refresh for those tools. Manual status reconciliation can read or mutate the same host state. |
| `serve.ts` → `spend-guard.ts` | Reads `~/.ais/config/spend-guard.json`, provider mappings and cached account state through `src/spend/`. Updates `~/.ais/cache/spend-guard.json`. `processes.ts` reads local procfs for the breach action. The console agent count uses a different path. |
| `serve.ts` → `identities/pool/scheduler.ts` and adapters | Reads local pool registries, member limits and credentials. Swaps the active credential copy and writes registry active state and per-tool swap ledgers under `~/.ais/state/`. `claude-swap-auto.ts` exposes scheduler status. CLI and launch-time swaps also exist. |
| `serve.ts` → `gateway-ensure.ts` | Runs at start, every ten minutes and after relevant writes. `defaultCandidates` reads local wrapped registries and member grants and revocation markers. Gemini reads its local registry views and member files. `cli/gateway/apps.ts` and `kube-secret.ts` handle provisioning and delivery. Delivery can write legacy secrets and Codex homes. The SubQ gateway branch reads DB rows. |
| `serve.ts` → `gemini-registry-migrate.ts` | Checks Gemini logins and mutates the gateway registry through version-checked store writes. Run as a migration job during rollout. |
| `serve.ts` → `workers.ts` → `cli/usage/` | `warmUsageCaches` queues stale breakdown markers even in external collector mode. Internal mode also schedules snapshot, breakdown and rollup workers. A separate collector polls transcript databases and creates `~/.ais/cache/usage/collector.external`. |
| `serve.ts` → `identities/model-price-source.ts` | Hydrates and replaces `~/.ais/cache/model-prices.json` or the explicit cache path. Refreshes on an interval. Keep the validated snapshot in replica memory with jitter and bounded refresh, or publish a shared revision. |
| `serve.ts` → `reset-expiry-push.ts`, `web-push.ts`, `push-state.ts` | Expiry ticks call the host limits scan when subscriptions exist. The pool tick uses gateway review. Local mode uses `push-vapid.json`, `push-subscriptions.json`, `reset-expiry-push.json` and `pool-threshold-push.json` under the push or web state directory. Gateway mode uses encrypted store rows. Explicit file paths force local mode. |
| `serve.ts` → `browser-authorize.ts`, `sessions-db/source.ts` | Browser start-up configuration can read the legacy secrets file before injected values. Session source announcement reads configuration and may probe the database. Cluster session routes use the transcript archive path in `sessions-store.ts`. |

### Request paths and files

| Area | Reads and writes across module boundaries |
| --- | --- |
| Registry reads and edits | `app.ts`, `registries.ts`, `gateway-registry.ts`, `gateway-identities.ts` use `cli/identities/resolve-tool.ts` and `identities/store.ts` for tool `identities.json` loads. Local edits use `identities/actions`, retirement, tombstones and provider credential helpers. They change registries and, where required, create or retire identity directories and credential material. Gateway mode uses encrypted rows and versions, with local Gemini reads still present in `GATEWAY_ONLY_READERS`. Gemini, SubQ and Bedrock legacy registries and member copies are under `~/.ais`. |
| Auth status and writes | `auth.ts`, `subq-auth.ts`, `gateway-renewal.ts` and `gemini-login.ts` enumerate registries, credential files, member mirrors and revocation markers. `identities/credential-paths.ts`, `gateway-routed.ts`, `gateway-members.ts` and `account-info.ts` supply path and account reads. Local Z.ai writes use `identities/zai-auth.ts`. Gateway key routes use store rows. |
| Auth file families | Claude reads `.credentials.json` and `.claude.json`. Codex reads `auth.json`. Grok probes `credentials.json`, `auth.json` and `auth.toml`. Kimi reads `credentials/kimi-code.json`. Pi reads `auth.json`. Z.ai reads its Crush config. OpenCode reads scoped `auth.json` and account data from `opencode.db`. These paths are relative to the configured tool identity root, including the seven mounted provider trees where those roots reside. |
| Login | `auth.ts`, `login-flows.ts`, `login-specs.ts`, `gateway-login.ts`, `gemini-login.ts` and `oauth-callback.ts` resolve registry entries and real binaries. The CLI manager reads or prepares identity config, tracks credential fingerprints, writes staging and promotion files, and pushes grants and markers through gateway host sync. Direct mode can run terminal handoff. Gemini checks the previous grant and uses the member store to read and persist the replacement. Status, submit, callback and cancel depend on the owner process. |
| Limits and resets | `app.ts` → `workers.ts`, `scan-worker.ts`, `expensive.ts` → `cli/limits/collect.ts` and provider fetchers. Reads registries, account files, live credentials and last-good limits. Provider paths can renew grants and replace caches. Claude writes last-good, lock and failure files under `~/.ais/cache/claude-limits/`. Grok can read `logs/unified.jsonl`. `gateway-limits.ts` merges using local `loadAll`. `claude-resets.ts` uses a local OAuth token and updates the Claude cache when gateway admin is absent. Codex reset and pool review use the gateway. |
| Usage, projects and breakdown | `gateway-usage.ts` uses local registry labels and the native Tokscale zone config even with ledger data. `pools-usage.ts`, app grouping, agents, browser targets and widget loaders use registry, member and account reads. Local mode calls `cli/usage/run.ts`, `snapshot.ts`, `breakdown-snapshot.ts`, `breakdown-daily.ts`, `breakdown.ts` and `projects.ts`. They read provider session files and databases. The AIS usage cache holds `snapshot.json`, `projects.json`, native batches, request markers, rollup shards, revisions and status files. Native Tokscale can use its own config and database. Optional `bunx` paths use the configured Bun cache under `~/.bun` in the current manifest. |
| Sessions | `scan-worker.ts` calls `cli/resume/collect.ts` and `cli/sessions/` to resolve local identities and read tool JSONL, session directories or databases. `sessions-db/read.ts` can compare archive and host reads in auto mode via `compare.ts` and `compare-host.ts`. Cluster request handlers in `sessions-store.ts` and `transcripts/routes.ts` take the archive path. The source enum for scan workers is a separate switch. |
| Local models, status and metrics | `shared/local-models.ts` searches `~/.ais/models` and configured model roots. `shared/connectivity.ts` reads and writes `~/.ais/cache/online.json`. Status uses `shared/resolve-binary.ts` and checks registry paths. Metrics read T3 favourites snapshot files. |
| Files, backups and permissions | `files.ts` reads registry roots, dot directories and the AIS root. It checks lexical and real paths on each access. It writes the previous bytes to `file-backups/` under web state, then uses a temporary sibling and rename. `scripts/backup.ts` reads AIS backup configuration and selected tool files and writes the backup Git repo and lock. `permissions.ts` reads settings in worktrees and identity folders and replaces `~/.ais/state/permissions-cache.json`. |
| Configuration and gateway delivery | `gateway-apps.ts` and `browser-bindings.ts` use `cli/gateway/secrets-file.ts` for optional local discovery. `gateway-registry.ts` and login delivery use `gateway/host-sync.ts` for store settings. Gateway app rotation and ensure can write the legacy secrets file and Codex home auth. Require explicit bindings in cluster mode. |
| Guard and pod metadata | `guard.ts` uses procfs for the local same-UID exception. `agent-pods.ts` can read projected Kubernetes service account files for metadata API access. Keep the latter as a projected volume. |

The pure DTO, series, metrics, lifecycle, parser and response helpers add no host file operations. In particular, archive parts, ledger rollups, reset settings and browser bindings come through their database, object store or admin clients. Their downstream configuration reads are covered above.

## Portable replica design

Make console mode explicit. In HA mode use a pod-local home, packaged static assets and a writable private scratch directory if needed. Skip local registry and secret discovery, host scanners, PID state and the local working-directory fallback. Keep local CLI discovery and same-UID access in local mode. Use a non-root identity and a read-only container filesystem outside scratch.

### Registries and shared state

- Use task 14.531 to supply one typed registry reader backed by gateway store rows. Keep aliases, tombstones, retirement and pool membership rules.
- Use this reader in status, limits, usage, app labels, agents, widgets, authentication and browser target selection.
- Read Gemini membership and renewal state from the store. Read account display fields through a redacted metadata contract. Keep raw credentials out of responses.
- Treat missing rows and failed reads separately. Return a scoped unavailable status if an authoritative read fails. Never fall back to a host mirror in HA mode.
- Set one usage timezone in deployment configuration or use the rollup revision's zone. Remove the Tokscale config read in HA mode.
- Keep the existing registry compare-and-swap. For retirement and login, use a generation check and an idempotent transition with credential cleanup on retry.
- Use the existing encrypted push rows for VAPID, subscriptions, stages and episodes. Require store configuration so a temporary failure cannot cause local fallback.

### Console authentication

Use one versioned console bearer secret from Cloudwarden, injected read-only into all replicas and the trusted ingress component that supplies it. Keep it separate from admin and store keys. This replaces per-boot token generation in cluster mode. Keep `server.json` solely for local CLI lifecycle discovery. Replicas never write shared PID or bearer files. Accept current and previous versions during rotation. Deploy both versions to all verifiers before issuers switch. Remove the previous version after client migration. Use the existing authenticated ingress boundary and explicit allowed Hosts. Retain the current exposure and access policy on each client route. Preserve `X-AIS-Console: 1` for API writes. Disable the same-UID shortcut in HA mode and strip caller-supplied internal credentials at ingress.

First verify how the current ingress and remote clients get console access, including whether any consumer reads `server.json`. Test the browser, TUI and widgets on the canary before switching. Keep the old credential path available on the old backend during rollback. The HA tier and host service use a separate service credential. Never send gateway admin credentials or OAuth codes to logs.

### Login and host requests

Use one allowlisted dispatch table with method and path, plus widget panel ID where necessary. Validate the console request before dispatch. Access `ais-host` through a private ClusterIP with an ingress NetworkPolicy. Enforce service authentication and the mutation guard on the host service. Forward only required headers. For host service connection failure, return HTTP 503 with code `host_unavailable` and message `This action needs the host service. The host service is unavailable.` A host operation with an uncertain result needs reconciliation before another attempt. The host outage must leave portable readiness green.

Initially send login start, callback, flow list, status, submit and cancel to the same host manager. Preserve the external callback URL. The Codex loopback callback replay must reach the process that owns the flow. Start new flows on one owner during cutover. Let old flows finish or offer an explicit restart before the old owner stops. A process loss interrupts a CLI PTY flow. Give the user a restart action and an explicit terminal status.

Later use a fenced login worker and shared flow metadata with expiry, owner, phase and result. Store Gemini state and verifier encrypted with a short TTL. Claim each callback or code exchange once. Keep CLI stdin, PTY and vendor files on the owner worker. Use a private job directory and a pinned real CLI. Revoke the claim on cancellation and check the generation before grant promotion. A worker lease lets another worker mark a lost PTY flow failed. It cannot transfer a live PTY.

Keep file backups with the host file owner. Serialize edits per canonical path. Compare the client revision before taking the backup. Keep the backup and replacement in the same owner's control. Preserve the Git backup lock and verify a recovery from the pre-edit copy.

### Caches, events and singleton work

Keep bounded read caches per replica. These include widgets, usage series, model and pricing data, archive parts and event responses. Cache keys must contain the relevant query, registry or rollup revision and configured zone. Apply per-key single-flight and bounded upstream concurrency. Size the PostgreSQL pools for three replicas plus surge. Avoid multiplying provider refresh calls by the number of views or replicas.

Publish a shared revision after each committed mutation. Poll revisions with jitter. PostgreSQL notifications can reduce latency if the listener uses the session connection. Polling still detects missed notifications. Current process-local invalidation alone leaves other replicas stale. Each SSE connection has one owner. On reconnect to any ready replica, send a fresh snapshot or invalidate all topics. Use persisted event IDs only if the contract promises replay. Cap output queues and close streams on drain so clients can reconnect. Do not require sticky sessions.

| Job | Owner and failure handling |
| --- | --- |
| Auth refresh, `AIS_AUTH_REFRESH_INTERVAL_MS` | Gateway renews gateway-owned grants. Keep one host owner for remaining direct grants. HA processes must never run local OAuth refresh. If a redundant worker takes over a direct grant later, fence on credential generation and fail closed when ownership is unknown. |
| Spend guard and pool swap | Keep host actions on their owning host. Do not enable host PID access for HA. Report host status as unavailable if the service fails. Before any failover worker can replace a grant, prove write fencing against CLI and launch-time actors. |
| Herdr | No bridge runs in the current console. The local Herdr launcher can start a local daemon. There is no cluster Herdr job to elect. |
| Reset expiry and pool alerts | One PostgreSQL lease per job. Use the gateway limits source. Manual checks enter the same job. Claim delivery by subscription, grant and stage before send, then record the result. A crash after provider acceptance can duplicate delivery. Use stable notification tags and bound retries. |
| App ensure and delivery | Keep one host writer initially. Move to a leased worker with a durable delivery record and revision checks after Plan M. Preserve atomic app creation and distinguish creation from delivery success. |
| Gemini registry migration | Run once in a versioned migration job. Retain its compare-and-swap and prove safe reruns. |
| Usage collector and price refresh | Leave the host collector under its existing supervisor. Disable sampler and marker writes in HA. Price refresh can run per replica with jitter since it reads shared data and writes only private cache. |

Use the shared PostgreSQL engine. For an HA job, acquire a named lease with an atomic conditional update using database time. Renew before expiry. Assign a monotonically increasing fencing value to each new owner. Validate that value at durable state changes. On renewal failure, stop new work and cancel work that can still stop. For a provider action that cannot check the fence, use provider idempotency or reconcile the outcome before another attempt. A PostgreSQL session advisory lock is an option only on the session route. Use `AIS_GATEWAY_SESSION_DATABASE_URL` for session operations. Use the transaction route for short lease-row updates.

### Plan M

Plan M makes the gateway DB the target for gateway app tokens and Cloudwarden the target for `mcpOAuth`. The current node files are interim copies. Producer and consumer cutover must precede removal of those copies. Use the credential store for gateway-owned vendor grants and the ledger or archive for history. Retire Codex home and legacy secrets delivery after consumer verification. This removes the host dependency from app ensure and rotation once delivery uses only shared services. It also lets a worker run supported logins with private scratch. Plan M does not move arbitrary file editing, Git backups, process control, local model discovery or host permissions into the database. Keep those operations on the host service or retire them with owner approval.

## Rollout and cluster manifest changes

The cluster uses Kustomize under `ais/k8s/`. Make the following changes in the cluster repository in one rollout PR after the required console image is available.

1. Add `console-ha-deployment.yaml` and `console-ha-service.yaml` with unique selectors. Leave the existing `ais` deployment and service in place during validation.
2. Install three replicas with required host anti-affinity or hard topology spread across hostname domains. Use `maxSkew: 1`, `DoNotSchedule` and three eligible domains. Check room for a surge pod or use hard spread that permits a surge on an occupied domain. Use `RollingUpdate`, `maxUnavailable: 0`, `maxSurge: 1` and `minReadySeconds`.
3. Remove the node pin and all ten hostPath volumes from HA. Remove the host home mapping, host Bun cache and host scan env. Set portable mode, an image asset path and explicit shared config. Keep gateway admin, store and archive access, including object read and encryption credentials. Keep the widgets port and links. Use a projected secret or environment for the versioned console secret. Add only a private `emptyDir` if scratch requires it.
4. Stage `console-host-service.yaml` against the existing single pod after it can verify internal requests. Keep existing host mounts on this backend during validation. Later rename or replace that backend with `ais-host` using exclusive writer handover. Never start overlapping host schedulers or file writers.
5. Update `rbac.yaml`, `headlamp-rbac.yaml` and NetworkPolicy. Give HA the agent metadata list permission only. Check for the bindings to the existing service account outside the AIS Kustomization before switching. Keep host delivery privileges on the host worker during transition. Keep the host service private. Allow only the HA identity and required monitoring. Move widgets service proxy access with the widgets endpoint.
6. Add a `policy/v1` PodDisruptionBudget for the HA selector with `minAvailable: 2`. Confirm that node drain leaves two ready endpoints. Include all added manifests in `kustomization.yaml`. Pin the image in `kustomization.yaml` through the existing release process. Isolate the canary pin from the old deployment during validation.
7. Set startup, readiness and liveness probes on the HA listener. Use `/api/ready` for readiness. Check the real SPA and an authenticated portable API call through the canary client route before switching. Verify widgets readiness on its client path. Readiness must validate the portable bootstrap. Liveness must remain independent of DB or host availability.
8. Update `httproutes.yaml` for the console routes and their backend policies. Stage a private canary path or route. Check the existing mappings before switching. Keep gateway routes and services on their present backend. Switch all console routes and dashboards only after three Ready replicas serve from three distinct nodes.
9. Keep the old console service as the rollback backend until acceptance. Restore the old route weights or backend references on rollback. Keep image and schema changes compatible with both deployments. Retain the old host service during rollback so file and login requests have one owner.
10. Scrape HA instances by pod or endpoint. Keep host metrics on the host scrape. Update readiness and outage alerts before removing the old scrape target. Verify continuous collection in VictoriaMetrics.

On SIGTERM, make readiness fail immediately, stop new work, close SSE streams, then drain accepted requests and response bodies. Use the existing lifecycle tracking in `serve.ts` and `lifecycle.ts`. Give the pod a termination grace longer than the longest allowed request plus endpoint removal time. Remove ingress endpoints as soon as the pod drains. Use router retries for safe reads before response headers when an endpoint vanishes or reports drain. An idempotency contract must cover any retried mutation. A node failure can break an open connection. Zero downtime means the service stays available and clients reconnect. It cannot guarantee that a killed replica completes the request it held.

## Acceptance evidence

- Run the image with an empty private home, no hostPath and no local CLI. Deny writes outside scratch. Check all portable routes against contract fixtures.
- Trace filesystem opens and child processes during boot, representative requests and SIGTERM. Verify no host paths, state files, scanner children or collector markers.
- Compare gateway rows, labels, limits, history, pools, archive and widget output before switching. Exercise no data, dependency errors and stale metadata.
- Route one bearer to every replica. Exercise rotation, rejected Hosts, missing mutation headers and the separate widgets allowlist.
- Send concurrent registry writes to different replicas. Verify compare-and-swap and a single retirement or login promotion.
- Open SSE on each replica. Mutate through another. Verify revision propagation, reconnect and a current snapshot after pod deletion.
- Send a slow authenticated read through the real client route. Delete its pod with SIGTERM and verify the accepted response finishes. Repeat with forced loss and record retry and recovery.
- Remove one node from the canary test path under read load. Show one replica per node before the fault and two ready endpoints during the fault. Confirm traffic, widgets and alerts.
- Stop the host service in the test. Verify scoped 503 errors and continued portable traffic. Restore the service and verify writes, backup recovery and a complete login.
- Kill a leased worker at each claim, side-effect and commit boundary. Verify bounded takeover, stale-owner rejection and the provider reconciliation rules.
- Save rendered manifests, pod placement, EndpointSlice changes, request and reconnect results, and metrics covering the cutover. Compare the pre-cutover and post-cutover error rates.

## Phased PRs

Each row is one PR. Sizes are engineering estimates, excluding review and release wait.

| PR | Size | Scope and acceptance |
| --- | --- | --- |
| **1. Hostless console read plane** | L, 3 to 5 days | Biggest availability gain. Add explicit HA mode, shared bearer, portable readiness and host dispatch. Use task 14.531's registry contract for labels and pool metadata. Wire the gateway limits, usage and auth read sources. Prove an empty-home boot and three replicas in integration tests. |
| 2. First HA rollout | M, 1 to 2 days | Add cluster manifests, probes, private host service, safeguards and metrics. Run the canary and failure proofs. Switch routes after three Ready endpoints. |
| 3. Shared console jobs and revisions | M, 2 to 3 days | Publish mutation revisions and lease the notification jobs. Prove distinct replicas see the same update and that worker failover preserves job state. Use polling and disable duplicate schedulers in PR 1 until this lands. |
| 4. Store-backed app delivery | L, 3 to 5 days | After Plan M consumer migration, move ensure and rotation delivery to the shared stores. Prove retryable delivery and remove the host token-copy paths. |
| 5. Portable login worker | L, 3 to 5 days | Move supported login flows to a scoped worker. Test callback ownership, cancellation, loss and restart. Keep remaining host-specific flows on the host service. |
