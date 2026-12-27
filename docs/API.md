# AIS Console API (v1)

The console server is a local-only HTTP API that exposes AiProfileSwitcher's
existing engines (identity registries, limits fetchers, usage aggregation,
resume readers, auth helpers) to two frontends:

- **WebUI** (`apps/web`, Vite + React + shadcn/ui), served by the same process.
- **TUI** (`apps/tui`, Rust + ratatui), which polls this API over HTTP.

Both frontends are live views. The WebUI uses events for limits, usage and reset settings. The TUI polls the JSON API.
The server caches expensive reads.

## Server lifecycle

- Started/stopped via `ais web start|stop|status|open` (background by default).
- Binds `127.0.0.1` only. Default port: `47129` (override: `--port` / `AIS_WEB_PORT`).
- State file: `~/.ais/web/server.json` = `{ pid, port, token, startedAt }`.
  - `token`: random per-boot bearer token, for non-browser clients (the TUI
    reads it from this file).
- Client authentication (either suffices):
  - `Authorization: Bearer <token>` from `server.json`, or
  - request originates from a loopback peer **running as the same user as the
    server** (Linux: peer socket uid from `/proc/net/tcp{,6}`; unknown or
    unreadable is untrusted, so 401) **and** its `Host` header is
    `127.0.0.1[:port]` or `localhost[:port]` (DNS-rebinding guard). Other
    local accounts must present the bearer token. Off Linux the uid check is
    skipped.
- Mutating requests (`POST`/`PUT`/`PATCH`/`DELETE`) additionally require the
  custom header `X-AIS-Console: 1`. Browsers cannot attach custom headers to
  cross-origin "simple" requests without a CORS preflight (never granted), so
  this closes CSRF for form/fetch attacks from hostile web pages.

## Conventions

- All endpoints are prefixed `/api`.
- Errors: `{ "error": string }` with a 4xx/5xx status.
- Identities are always qualified per tool registry: `(tool, identity.name)`.
  The same name may exist in several registries.
- Secrets are masked by default. Fields named like keys/tokens/cookies come
  back as `{ "masked": "sk-s…abcd" }`. Full values are only ever written, never
  read back through the API.
- Money/percent fields are numbers; timestamps are ISO 8601 strings.

### Polling intervals

| Endpoint | Interval |
|---|---|
| `/api/status`, `/api/processes` | 3s |
| `/api/identities`, `/api/auth` | 10s |
| `/api/local-models` | 10s (connectivity is file-cached: 60s online, 5s offline) |
| `/api/sessions/tree` | 30s (server caches 15s) |
| `/api/sessions/transcript` | 3s for an open chat (server caches 4s; appended lines appear within one poll interval) |
| `/api/files/*` | on demand |
| `/api/limits` | 60s for polling clients (server caches 45s) |
| `/api/usage` | 60s for polling clients (server caches the default read for up to 60s) |
| `/api/usage/series` | 60s (same cache and refresh path as `/api/usage`, topic `usage-series`; send `If-None-Match`) |
| `/api/spend-guard` | 60s |
| `/api/gateway/usage`, `/api/gateway/apps` | 60s |
| `/api/logs/resets` | 60s, first page only (a page opened with "Load more" stops the poll) |
| `/api/models`, `/api/models/:id` | 60s (the gateway caches a run for 30s) |
| `/api/pricing` | 300s (reads in-memory LiteLLM cache, built-in tables, and recent live models) |
| `/api/usage/projects` | 60s (gateway rollup read on a cluster console; file read on a host install, the host collector rewrites it each cycle) |
| `/api/usage/breakdown/series` | on the `usage-breakdown` event; revalidate with `If-None-Match` (gateway rollup read, or rollup file reads without a gateway). `ais tui` polls it every 60s (3s after an answer with a `building` identity, never overlapping; 30s request ceiling) |

## Endpoints

### Console events

`GET /api/events` uses the same authentication as the JSON API. It returns `text/event-stream`.

- `ready` opens the stream. `heartbeat` confirms that the connection is active every 15 seconds.
- `change` carries a JSON array of topics. Topics are `limits`, `usage`, `usage-series`, `pools-usage`, `gateway-usage`, `usage-projects`, `usage-breakdown`, and `auto-reset`. `usage-breakdown` changes when the collector rewrites a daily breakdown rollup: revalidate `GET /api/usage/breakdown/series`.
- `rollover` ends the response after approximately 25 seconds, before the 30-second public ingress timeout.
- The WebUI opens one stream per tab. It keeps the last results visible during a reconnect and refreshes active queries once when the stream resumes.
- Scoped limit rechecks after a manual Codex reset continue until reconciliation ends.

The observer shares the same reads as the default JSON routes across all streams. It keeps the same cache and observation schedule when a stream rolls over.
The observer checks reset rules and automatic claims every 10 seconds, limits every 45 seconds, and aggregate usage every 60 seconds.
It checks project usage every 120 seconds and the breakdown rollup files (stat only) every 20 seconds. Pending usage snapshots use shorter intervals.

### Status

`GET /api/status`

```jsonc
{
  "ok": true,
  "version": "0.2.1",            // ais version
  "uptimeS": 123,
  "home": "/home/me",
  "aisHome": "/home/me/.ais",
  "tools": [                      // one entry per ToolConfig
    {
      "toolName": "claude",
      "realBinaryName": "claude",
      "registryPath": "/home/me/.claude/identities.json",
      "registryExists": true,
      "binaryPath": "/home/me/.local/bin/claude" // resolved real binary, null if not found
    }
  ],
  "sessionsSource": "files"       // "store" on a cluster console (see "Sessions source"), "files" on a host install
}
```

### Peak concurrent agents

`GET /api/dashboard/concurrency?range=24h|7d|30d&granularity=15m|1h|6h|1d&provider=<name>`

Returns sweep-line peak concurrent running agents per UTC time bucket by proxying the gateway admin route `GET /usage/concurrency`.

- `range`: `24h` (default; `15m`, `1h`, `6h`), `7d` (`1h`, `6h`, `1d`), or `30d` (`6h`, `1d`).
- `granularity`: optional; defaults to `1h` for `24h`/`7d` and `1d` for `30d`. Invalid combinations return `400`.
- `provider`: optional gateway provider filter.
- Each request keeps its session active over `[ts - clamped_latency_ms, min(now, ts + AGENT_ACTIVE_WINDOW_MS)]` (`AGENT_ACTIVE_WINDOW_MS` = 10 min, `latency_ms` capped at 15 min). Overlapping intervals for the same session merge; gaps longer than 10 minutes split into separate intervals. Model requests without a `session_id` count as 1 active agent per `(app, provider, identity)` group, matching live `/api/processes`.
- Live-parity snapshots (including idle running Kubernetes agent pods and host agents) are sampled every 30 seconds by the console via `POST /usage/concurrency/sample` into `gateway_agent_concurrency_samples` (truncated to 30-second boundaries, merged with `GREATEST` across HA replicas, retained 35 days). `GET /usage/concurrency` merges sweep-line peaks with sample peaks per bucket before computing `rangePeak`, `rangePeakAt`, and `averagePeak`.
- Optional historical pod floor: when `AIS_METRICS_QUERY_URL` (Prometheus/VictoriaMetrics-compatible base URL) and `AIS_AGENT_PODS_GROUP` are both set and `provider` is omitted, `GET /api/dashboard/concurrency` queries `max_over_time(count(kube_pod_status_phase{namespace="agents",phase="Running"}==1)[<bucket>s:])` (3 s timeout, 60 s cache, graceful fallback on error) and raises each bucket peak to at least the running pod count before computing summaries.
- Fields: `range`, `granularity`, `since`, `until`, `bucketMs`, `rangePeak`, `rangePeakAt`, `averagePeak`, `currentRunning`, `totalSessions`, `truncated`, `coveredFrom`, `buckets` (`ts`, `endTs`, `peak`, `sessions`), `asOf`, optional `unsupported: true` (when admin returns `404`), and `error`.
- When the store scan hits its row cap, newest intervals are kept first, `truncated` is `true`, and `coveredFrom` gives the earliest ISO UTC timestamp guaranteed complete.
- Never fabricates zeros on error or malformed upstream responses.

### Live processes

`GET /api/processes`

Gives the count of running agents. The answer holds one field, `gateway`.

**The count is `gateway`.** Agent sessions run in many pods, and the console sees only
its own process table. So the console counts agents from the gateway session ledger
(admin `GET /usage/sessions`) and from the gateway request ledger (admin
`GET /usage/models`). The rule is one exported constant,
`AGENT_ACTIVE_WINDOW_MS` in `src/server/gateway-agents.ts`: an agent is running when
the gateway served a request of its session in the last 10 minutes. The widget panel
`agents` counts with the same code, so both show one number. The ledger writes a row
when a request ends, and the admin API has no in-flight count (the
`ais_gateway_inflight_requests` gauge is per replica on the proxy listener), so the
window also covers a request that is still in flight. The session ledger holds only requests
that carry a session id. The gateway reads an id from Claude Code, Codex and OpenCode requests, and from the
`prompt_cache_key` of a request body. A client that sends no id (for example a grok, kimi or zai client)
has requests in the request ledger only. Its requests in the window that no listed session explains count as
one agent for each app, provider and account. This is a floor: the gateway cannot tell several agents of one
app and account apart without an id. Such an entry has `sessionId: null` and `noSessionId: true`. A read
of either ledger that fails gives an error, never a smaller count. Both reads cover the same instants: one `since`
and one `until`, 5 seconds before now, because the gateway writes finished requests to the ledger in batches (every 2
seconds), and a batch between the two reads would otherwise show a false agent. A session whose requests in the window
all failed is not in the session list; the admin lists it as `failedOnly`, and the console counts it as a session. A
`prompt_cache_key` is chosen by the client. It may be one value per user, so several conversations can show as one
session, and it can hold a user name or id, which the console shows as it is.

- `gateway.total`: the number of running agents, or `null` when the ledger cannot be
  read. `null` always comes with `gateway.error`; a failed read is never `0`.
- `gateway.rule` and `gateway.windowMinutes`: the rule as text, for example
  `gateway sessions active in the last 10 min, plus one per app and account with model requests but no session id`, and its window.
- `gateway.noSessionId`: how many of `total` are agents with no session id (one per app,
  provider and account). `0` when `error` is set. Only model-route requests count: account calls,
  model lists and dashboard probes are tagged as non-model routes (`route_kind`) and never make an agent,
  while model-route refusals with no model name still count. Legacy rows without `route_kind` fall back
  to the model/token rule. Since 5 Dec 2026 meta calls (model lists, usage and limit reads, token reads, `count_tokens`,
  unknown GET paths) write no ledger rows at all, so request counts on `/usage/models` drop (old meta rows age out).
- `gateway.groups`: one entry per gateway app and provider: `app`, `provider`,
  `sessions`, `noSessionId` (how many of the sessions have no session id), `identities` (the account that served the latest request of each session,
  with the sessions it serves now, most first) and `lastSeen`. The sessions of all
  groups add up to `total`.
- `gateway.sessions`: the running sessions themselves, newest request first: `sessionId` (`null` for an agent with no
  session id, which also has `noSessionId: true`), `app`,
  `provider`, `identity` (the account that served the latest request), `startedAt`, `lastRequestAt`,
  `project` (the validated `org/repo` project label when known, or `null` when unattributed),
  and `requests` (for an agent with no session id: the requests no session explains), plus `route` and `pool` (see below) and
  `accounts` (each account of the session with `turns`, token counts and `firstSeen`/`lastSeen`; empty for an agent with no session id).
  It is the list behind `total` and `groups`. `route` is `pool` when the gateway app serves a pool (then `pool` is the NAME OF THE AIS POOL, never the app name: the app is
  the separate `app` field, and a Claude app and a Codex app that serve pools of one name give one `pool` value; the app target holds no pool
  name, so the console reads it from the pool registry of the provider;
  `pool` is `null` while `route` is `pool` when that name is unknown; when the provider has several live pools, the pool whose allowed members include `identity` is
  the `pool`, and the live pool names joined with `, ` are used only when no single pool holds that account, or for an idle pod row, which has no account), `pin` when the app is pinned to one login (`pool` is null: a direct agent), and
  `unknown` when the app list (admin `GET /apps`) cannot be read or does not hold the app. An unknown route is never shown as direct.
  A failed app read does not fail the count.
- `gateway.truncated`: true when the admin cut its session list (at 1000 sessions).
  `total` stays complete; `groups` then cover the newest sessions only.
- `gateway.unlisted`: only when `truncated` is true. Groups (`app`, `provider`, `identity`, `requests`, `lastRequestAt`) of
  the request ledger that no listed session names. They may be agents with no session id or sessions that the cut removed,
  so they are NOT in `total` or `noSessionId`. Empty when the list is not cut.
- `gateway.asOf`: when the count was read. One read serves every caller for 10 seconds.
- `gateway.idle` and the pod read: when the console runs in the cluster (the service account files exist) and the variable
  `AIS_AGENT_PODS_GROUP` names the label group of the agent runtime (deployment config; the repository holds no host name), it also
  lists the running agent pods of the namespace `agents` as METADATA only (the Kubernetes `PartialObjectMetadataList`; label selector
  `app.kubernetes.io/name=agent,app.kubernetes.io/managed-by=agent-runtime,<group>/provider!=exec`, so one-off exec pods are left out;
  field selector `status.phase=Running`; no spec, env or status is read). Every running pod is one agent, also a pod that waits and
  sent no request in the window. A pod names its gateway app (the `<group>/gateway-app` annotation), its provider (the
  `<group>/provider` label) and its identity (the `<group>/identity` annotation). A pod that is being deleted is skipped. Matching
  rule: the ledger cannot name the pod of a session, so the match is by COUNT per gateway APP, never by provider (the provider
  label of a pod can differ from the provider of its app in the ledger: a zcode pod on a Z.ai app, a pi pod on an app of another
  provider). With P pods and L ledger agents (sessions and agents with no session id) of an app, the first L pods (oldest first) are
  the ledger agents and the other P - L pods are idle: each is one entry of `gateway.idle` (`app`, `provider` the provider of the
  app from the app list, the pod label only when the app list does not hold the app, `identity` the pod was started with, `route`
  and `pool` by the rule of `sessions`, `startedAt` the pod creation time, and `project: null`). `total` and `groups` include them; `sessions` does
  not. An idle pod adds no identity to its group and no `lastSeen` (a group of idle pods only has `lastSeen: null`). Nothing is
  counted twice, a pod with traffic keeps its ledger entry, and ledger agents that match no pod (agents on a host) stay. A host
  agent of the same app as an idle pod can hide that pod, so the count is a floor. A pod with no gateway-app annotation is always
  idle, with the app `""` and an unknown route. With pods read, `rule` ends with `, plus one per running agent pod with no recent
  request`. The console needs a Role in the namespace `agents` that gives `list` on `pods` to its service account.
- `gateway.projects`: live per-project breakdown of running agents (`sum(projects.total) === total` whenever `total !== null`).
  Each entry holds `project` (`org/repo` or `null`), `total`, `working`, `waiting`, `idle`, and optional `unlisted: true`.
  Every distinct project appears individually (never grouped into an `"Other"` bucket). Agents without a reported project appear under
  `project: null`. When `gateway.truncated` is true, agents omitted by the gateway's session cap have unknown project and state and appear
  in a separate entry `{ project: null, unlisted: true, working: 0, waiting: 0, idle: 0 }` instead of being merged into unattributed waiting agents.
  Named projects sort by `total` descending then alphabetically; unattributed sorts next and unlisted sorts last.
- `gateway.notes`: short facts that limit the count. Empty when nothing limits it. `agent pods not read: <reason>` (inside a
  cluster only: `no pod label group configured`, `access denied by the cluster`, `timeout`, `unreachable`, `HTTP <code>`): the count is the ledgers only. A console outside a cluster adds no note. `agent pods not
  matched: the gateway cut its session list`: a cut list cannot be matched against pods. `agent pod list cut: some pods are not
  counted`. `gateway app list unreadable, pools unknown`: every route is `unknown`. `pool names unreadable, pool agents have no pool name`: the pool
  registry could not be read, so a pool agent has `pool: null`. `pool name unknown for <app>`: a pool app that has a row but no pool name (no pool record for its provider); its rows keep `route: pool` and `pool: null`.
  A failed pod, app or pool read never fails the count.

**The answer has no process list.** The console reads no process table for this route. Older
versions also sent `processes` and `scannedAt`, the agent processes of the console node. Those
fields are removed (5 Dec 2026). Every agent of that node is already counted through the gateway.
A client must read `gateway.total` and `gateway.asOf`.

```jsonc
{
  "gateway": {
    "source": "gateway-sessions",
    "rule": "gateway sessions active in the last 10 min, plus one per app and account with model requests but no session id",
    "windowMinutes": 10,
    "total": 5,                // null with "error" set when a ledger cannot be read
    "noSessionId": 1,          // agents with no session id, one per app, provider and account
    "groups": [
      { "app": "agents-claude", "provider": "claude", "sessions": 3, "noSessionId": 0,
        "identities": [{ "identity": "alice", "sessions": 2 }, { "identity": "bob", "sessions": 1 }],
        "lastSeen": "2026-11-30T01:59:00.000Z" },
      { "app": "agents-codex", "provider": "codex", "sessions": 2, "noSessionId": 1,
        "identities": [{ "identity": "carol", "sessions": 2 }],
        "lastSeen": "2026-11-30T01:55:00.000Z" }
    ],
    "truncated": false,
    "idle": [],                // running agent pods with no recent request (counted in total and groups)
    "notes": [],               // for example "agent pods not read: access denied by the cluster"
    "error": null,
    "asOf": "2026-11-30T02:00:00.000Z"
  }
}
```

### Claude swap pools

`GET /api/claude-swap[?pool=<name>][&usage=0]`

Members of a claude swap pool with the active marker, allowed flag and live
5h/weekly utilisation (`usage=0` skips the live calls). 404 when no/unknown
pool. `scheduler` is the daemon auto-swap status, or `null` when the
scheduler is not running (`AIS_CLAUDE_SWAP=0`).

```jsonc
{
  "ok": true, "pool": "shared", "active": "work", "auto": true, "thresholdPercent": 95,
  "accounts": [
    { "name": "work", "active": true, "allowed": true,
      "usage": { "status": "live", "fiveHour": { "utilization": 12, "resetsAt": "..." },
                 "sevenDay": { "utilization": 30 }, "maxUtilization": 30, "capturedAt": "..." } }
  ],
  "scheduler": { "ok": true, "enabled": true, "pools": [{ "pool": "shared", "auto": true, "lastCheckAt": null, "lastOutcome": null, "backoffMs": 0 }] }
}
```

### Spend guard

`GET /api/spend-guard`

Last-known per-AWS-account enforcement state (breach killer + cache writer
status). 503 when the daemon-side scheduler is not running. Machines with no
identity-to-AWS mapping report an empty `accounts` list. `config.mode`
decides the breach response: `"warn"` (the default, also when the key or
the whole `~/.ais/config/spend-guard.json` is absent) surfaces breaches
loudly but refuses nothing and kills nobody; `"enforce"` blocks new
launches at the gate and terminates active sessions on the transition into
breach.

```jsonc
{
  "ok": true,
  "running": true,
  "config": { "intervalS": 300, "killGraceS": 10, "mode": "warn" },
  "lastCycleAt": "2026-09-10T10:00:00Z",
  "lastError": null,             // joined cycle errors of the last pass, if any
  "accounts": [
    {
      "accountId": "123456789012",
      "profile": "acme-prod",
      "region": "eu-west-2",
      "budgetName": "acme-bedrock-monthly",  // absent when degraded
      "budgetLimitUsd": 1000,
      "budgetActualUsd": 12.5,   // the budget's own AWS-side spend
      "budgetTimeUnit": "MONTHLY",
      "periodStart": "2026-09-01T00:00:00.000Z",
      "periodEnd": "2026-10-01T00:00:00.000Z",
      "localEstimateUsd": 100.5, // offline token-based estimate (primary)
      "realReportedUsd": 55.5,   // Cost Explorer; present only when fetched this cycle
      "effectiveUsd": 100.5,     // max(local, every real source that succeeded)
      "breached": false,
      "enforced": true,          // false exactly when degraded
      "degraded": false,
      "reason": "…",             // degraded reason / breach summary
      "identities": ["acme-bedrock"],
      "computedAt": "2026-09-10T10:00:00Z"
    }
  ],
  "recentKills": [               // newest last, capped at 20
    {
      "pid": 4242,
      "tool": "codex",
      "identity": "acme-bedrock",
      "accountId": "123456789012",
      "command": "codex",
      "signal": "SIGTERM",       // SIGTERM within grace, else SIGKILL
      "reason": "spend 1004.12 reached cap 1000.00 (acme-bedrock-monthly)",
      "at": "2026-09-10T10:05:00Z"
    }
  ]
}
```

### Local models (TUI only)

`GET /api/local-models` (read-only; read by the TUI only, the web console has no page for it; same guard as every `/api` route)

```jsonc
{
  "online": true,                 // false when the probe fails or throws; never a 500
  "runner": "/usr/bin/llama-cli", // null when no llama.cpp runner is found
  "models": [{ "name": "tiny", "path": "/home/me/.ais/models/tiny.gguf", "sizeBytes": 12345 }]
}
```

### Identities

`GET /api/identities`

```jsonc
{
  "registries": [
    {
      "toolName": "claude",
      "path": "/home/me/.claude/identities.json",
      "identities": [
        {
          "name": "work", "label": "Work", "description": "...",
          "configDir": "/home/me/.claude/identities/work",
          "configDirExists": true,
          "colour": "#22c55e",            // only when explicitly set (normalised #rrggbb)
          "effectiveColour": "#22c55e",   // ALWAYS present: explicit or stable auto pick
          "directories": ["/home/user/Projects/acme/*"],
          "aliases": ["wk"],
          "retired": true,                // only when retired (absent means active)
          "retiredAt": "2026-10-08T12:00:00.000Z",  // when the retirement was recorded
          "excluded": "retired",          // gateway-only logins (gemini) only: why the login is left out
                                          // ("retired" | "pool" | "unknown" | "unreadable"); only "retired" sets `retired`
          "swapPool": { "accounts": ["work"] }  // only on a pool row: today gemini's derived `agent-pool`
        }
      ],
      "chromeProfileOverrides": [
        { "directories": ["..."], "targetIdentity": "personal", "label": "..." }
      ]
    }
  ]
}
```

The list holds one registry per wrapped tool, then one per gateway-only provider (a provider in `GATEWAY_PROVIDERS` with no tool
config, today `gemini` and `subq`). A gateway-only registry has `"readOnly": true`, a `path` of the gateway member store folder and one identity
per stored login (`configDir` is its member folder), then the derived pool `agent-pool` (an identity with `swapPool: {"accounts": [...]}`
that lists the logins the gateway pool app `agents-gemini` offers; `configDir` is the registry `path`; it is not stored and holds no
credential). No mutation below applies to it: the routes answer 404 for tool `gemini`. Gemini accounts are added in the Gemini account registry instead (see "Gemini accounts" under "Gateway identities").
A registry account with no login
is listed too (its `configDir` is the member folder it will use). Sign-in is `POST /api/auth/login` with tool `gemini`, for a
name in that registry only.

Mutations (all return the updated registry entry; body is JSON):

| Route | Body |
|---|---|
| `POST /api/identities/:tool` | `{ name, label, description?, configDir, directories?, aliases?, apiKey? }` |
| `PATCH /api/identities/:tool/:name` | `{ label?, description?, configDir?, colour?, codexLoginMethod? }` |
| `DELETE /api/identities/:tool/:name` | – |
| `POST /api/identities/:tool/:name/directories` | `{ pattern }` |
| `DELETE /api/identities/:tool/:name/directories` | `{ pattern }` |
| `POST /api/identities/:tool/:name/aliases` | `{ alias }` |
| `DELETE /api/identities/:tool/:name/aliases` | `{ alias }` |
| `POST /api/identities/:tool/:name/retire` | – |
| `POST /api/identities/:tool/:name/unretire` | – |

`apiKey` (zai create only) is forwarded to the respective auth writer and
never persisted anywhere else. Registry edits persist atomically via the
existing store. Deleting an identity never touches its configDir on disk.

#### Retiring identities

`POST .../retire` marks the identity retired (`retired: true`, `retiredAt`)
and deletes its stored credentials. It is irreversible for the credentials:
`POST .../unretire` clears the retired fields but does not restore them, so the
user logs in again. Retire is idempotent and returns the updated registry plus
a `purge` report (`{ removed: string[], warnings: string[] }`: paths and
messages only, never credential values). Errors use the uniform
`{ error }` body: `404` unknown tool or identity, `409` unretiring an identity
that is not retired. Both routes need the usual `X-AIS-Console: 1` header.

A retired identity is never launched, selected, probed, refreshed or offered in
the WebUI's launch/login actions: `GET /api/auth` reports it with
`state: "retired"` and no fixes, `POST /api/auth/*` mutations and login flows
for it answer `409`, and limits, sessions and resume skip it. Usage keeps it
(see Usage). Its configDir stays a readable and editable Files root, labelled
"(retired)", so its history remains browsable.

#### Codex sign-in method

Codex identities carry `codexLoginMethod`: `"device"` (default, always present
in the identity DTO for codex) or `"browser"`, for accounts that have device
codes disabled. `PATCH ... { "codexLoginMethod": "browser" }` sets it
(`"device"` clears it back to the default); any other value, or the field on a
non-codex tool, is a 400. CLI equivalent:
`ais identities update <name> --tool=codex --codex-login=browser`.

A browser identity's `POST /api/auth/login` runs plain `codex login` with no
browser launch. The flow's `authUrl` is codex's sign-in URL, `acceptsPaste` is
true and `instruction` explains the paste step. After signing in, the user's
browser lands on an unreachable `http://localhost:<port>/auth/callback?...`
page; they paste that full address to `POST /api/auth/flows/:id/submit`
(`{ code }`). The server checks the host (localhost or 127.0.0.1), the path,
that `code` and `state` are present, that `state` and the port match the auth
URL, then replays it as a GET to `http://127.0.0.1:<port>/auth/callback` on the
server host. Completion is detected as for any flow. The callback port is fixed
per host, so a second browser flow while one is active is a 409 naming the
identity already signing in.

#### Identity colours

Every identity carries a session colour for the WebUI's tree/chat views:

- `colour`: the identity's EXPLICIT colour, `#rgb` or `#rrggbb`
  (case-insensitive; normalised to lowercase `#rrggbb` on write). Absent
  unless set. `PATCH ... { "colour": "" }` clears it; an invalid value is a
  400. CLI equivalent: `ais identities update <name> --tool=<t> --colour=#rrggbb`
  (`--colour=` clears; `ais identities show` prints the effective colour).
- `effectiveColour`: ALWAYS present, ready to render. The explicit colour
  when set, otherwise a stable auto pick: `hash(tool + ":" + name)` over a
  fixed 16-colour palette (see `src/identities/colour.ts`, the single
  source of truth so CLI, server and web always agree). Auto colours are
  pure functions of the identity key: same identity, same colour, on every
  machine, across restarts, with no stored state.

A malformed `colour` in the registry file is a load error (validated at
read time); unknown extra fields around it are still preserved.

### Page preferences

`GET /api/preferences/filters` and `PATCH /api/preferences/filters` keep the saved filters and chart controls of the console pages.
The answer is `{ "pages": { "<page>": { "<key>": string | number | boolean | null } } }`. `pages` is `{}` when nothing is saved.
`PATCH` takes `{ "page": "usage", "filters": { "g": "month", "metric": "cost" } }`. It merges the keys into the page and answers all pages.
`PATCH` needs the `X-AIS-Console: 1` header. A page key matches `^[a-z0-9_-]{1,40}$`. A filter key matches `^[A-Za-z0-9_.-]{1,40}$`.
A value is a string (at most 1024 characters), a finite number, a boolean or null. A page holds at most 32 keys. The whole saved JSON is at most 64 KiB. A bad body answers 400.
With a gateway admin, the console asks the gateway (`GET` and `PATCH /ui-preferences` behind the admin bearer). The gateway keeps one durable key, `ui-prefs:v1:filters`, in the HoardDB KV (no expiry; `HoardKvClient.putJson` omits `expiration_ttl` without a `ttlSeconds`).
The gateway fails open: with no KV, or a KV that fails, it answers from an in-process copy. A `GET` that the gateway cannot answer gives `{ "pages": {} }`.
Without a gateway admin, the console reads and writes `~/.ais/config/ui-preferences.json` (atomic rename, mode 0600).
The web app stores the values in their URL text form. Precedence on a page: a key in the URL, then the saved value, then the page default. The web app also keeps a `localStorage` copy for the first render and sends `PATCH` after a short quiet time.

### Limits

`GET /api/logs/resets` reads the reset log: one row for every reset attempt, manual or automatic, Claude or Codex.
Rows are newest first. The log is append-only and never pruned.
Only resets that go through the gateway write a row. The local console with no gateway admin writes none.
The console checks the query, then asks the gateway admin API (`GET /reset-log`). `configured` is `true` when it asked the gateway.
Without a gateway admin it answers an empty page with `configured: false`, and the web page says that the log is unavailable.
Query keys (all optional): `identity`, `account`, `provider` (`claude`, `codex`), `trigger` (`manual`, `auto`), `outcome` (`reset`, `no_credit`, `already_redeemed`, `rejected`, `error`),
`from` and `to` (ISO date or date-time; both inclusive, and a date-only `to` ends at the end of that day, UTC), `limit` (default 100; a larger value is cut to 500) and `before` (the opaque cursor from `nextBefore`).
The web page sends the dates as ICT (UTC+07:00) day bounds: `from` is `<date>T00:00:00+07:00` and `to` is `<date>T23:59:59.999+07:00`. Its URL keeps `YYYY-MM-DD`.
`identity`, `account`, `provider`, `trigger` and `outcome` take a comma list (at most 64 items). A row matches when it equals any item of a list. Different keys combine with AND.
The server sorts a list and drops repeats and empty items. An empty list is no filter. One bad item answers 400 for the whole list.
`identity` holds bare identity names. `account` holds `<provider>.<identity>` tokens, for an identity name that two providers share. The web page sends a pool as the `account` tokens of its members.
A bad value answers 400. The web page polls the first page only (see the polling table).

```json
{
  "rows": [{
    "id": "123", "at": "2026-11-27T08:00:00.000Z", "startedAt": "2026-11-27T07:59:59.200Z", "provider": "claude", "trigger": "manual",
    "actor": "user:console", "identity": "name", "account": null, "pool": null, "grantId": "grant-id",
    "before": [{ "key": "weekly", "label": "seven-day", "percent": 100, "resetsAt": "2026-11-28T08:00:00.000Z" }],
    "outcome": "reset", "message": null, "resetsLeftAfter": 2,
    "after": [{ "key": "weekly", "label": "seven-day", "percent": 2, "resetsAt": "2026-12-04T08:00:00.000Z" }],
    "afterAt": "2026-11-27T08:01:00.000Z"
  }],
  "nextBefore": "MjAyNi0xMS0yN1QwODowMDowMC4wMDAwMDBafDEyMg",
  "identities": ["name"],
  "configured": true
}
```

`at` is when the attempt ended and the row was made. `startedAt` is when it started (`null` for a row that has no start time).
Rows are ordered by `at` descending, then `id` descending. `nextBefore` is an opaque cursor: send it back as `before` for the next page. It is `null` on the last page. Do not parse it.
`identities` lists every identity in the table, for a filter menu. The gateway caches the list for 60 seconds.
`after` is set only for a row with outcome `reset`. Every other row keeps `after` and `afterAt` `null`.
A window `key` is `five_hour`, `weekly`, `weekly_<model>` or another slug. `after` and `afterAt` are `null` until the first usage reading that follows the row arrives. They are set once.
A row holds no token, cookie or secret.

`GET /api/limits/auto-reset` reads the automatic reset settings of every provider through the gateway admin API. `GET /api/limits/{provider}/auto-reset` reads one provider.
It returns `configured: true` with the gateway's `providers`, or `configured: false` when the feature is unavailable.
`PUT /api/limits/{provider}/auto-reset/pool` accepts `name` and boolean `enabled` and requires `X-AIS-Console: 1`. Automatic reset is a pool setting only: the `identity` form answers 410.
The gateway validates the pool. See [Automatic resets for every pool](agents/gateway.md#automatic-resets-for-every-pool) for the fields.

`GET /api/limits?tool=&identity=&maxAge=S`

Returns the exact `ToolLimitResult[]` shape the CLI's JSON mode emits
(`status: live|cached|unavailable`, `windows[]` with `usedPercent`,
`resetsAt`, `overage`). `resetsAt` is a label in ICT with the UK time in brackets (`17:16 ICT Sun 29 Nov (10:16 GMT)`), whatever the server zone is; `resetsAtMs` is the exact epoch. Results are cached server-side; `maxAge` (default 45,
min 5) controls staleness tolerance. Concurrent identical requests share one
upstream fetch.

`GET /api/limits?refresh=1&tool=&identity=` is a manual refresh. `tool` is
required. It skips every 45 second cache for this fetch: the host scan runs with
a separate no-cache flag, and the gateway reads the provider again for that tool
(or for that one identity, when `identity` is set), including the Codex reset
credits. A `maxAge` of 0 or less is no refresh: the 5 second minimum stays.
The gateway keeps the load on the provider low. A read already in flight is
joined, and an identity whose last upstream read is under 15 seconds old keeps
that reading. A refresh that joins a plain read with an older reading starts its
own read. A new sign-in ends the 15 second wait for that identity. The whole answer
(the reads and the rows) takes at most 25 seconds. A read still running then
goes on in the background and its identity keeps the cached row. A Codex row
whose credit read is not done then uses the cached credits, marked `stale`.
On the console, a refresh never replaces a gateway card with a host-scan row.
A read that fails does not fail the answer. A row with a last known reading stays
`cached` and its `error` says why, for example that the login needs a new
sign-in. A row with no reading is `unavailable` and carries the same `error`.
The last known Codex reset credits stay on the row, marked `stale`, until a
spend drops them.

A row carries `plan` (short display label, e.g. `"Max 20x"`, `"Pro"`,
`"Team"`, `"Plus"`, `"Standard"`, `"Max"`, `"Go"`, `"Promax"`) only when
real wire data names the account plan: claude's profile plan (type and
rate-limit tier), codex's `planType`, kimi's `user.membership.level`, zai's
quota `data.level`, or an active OpenCode Go quota read. Grok exposes
no plan on their wires, so their rows never carry one.

Codex maps its `planType` in three steps. A known name keeps its short
label (`"Plus"`, `"Pro"`, `"Team"`, `"Enterprise"`, `"Free"`, `"Go"`). Any
other non-empty value shows the words of the wire in title case, split on
`_` and on whitespace: `promax` gives `"Promax"` and
`self_serve_business_prolite` gives `"Self Serve Business Prolite"`. A
placeholder value (`unknown`, `none`, `null`, `n/a` and `-`, in any case,
with the outer spaces removed) gives no `plan`. No label is ever invented.
An absent `plan` means that the provider exposes no plan, or that the plan
could not be read. Clients render nothing then, never a guessed label.

`GET /api/limits?tool=claude&raw=1` (optionally with `identity=`) adds two fields to each Claude gateway row, for diagnosis:
`providerBody` is the last raw Anthropic usage body that the gateway read for the member, and `providerBodyAt` is the time of that read.
Only the usage schema survives redaction (figures, flags, ISO times, `limits[]` kinds and groups, model display names, grant labels). Every other
string, and any subtree under a key that names an identity or a credential, is replaced with `"REDACTED"` before the gateway stores it and again
before the console returns it. The gateway admin route returns the body only for `?body=1`, which the console sends only for `raw=1`. `raw=1`
needs `tool=claude` (otherwise 400), skips the shared 45 second event cache and has the same access as the rest of the console API. The default
answer never carries `providerBody`, and no web page shows it.

A Claude row has `noSessionLimit: true` when the provider body shows no 5-hour window (`five_hour` is null or missing, and `limits[]` has no
`session` entry). The Identities page then shows a `session (5h)` row with the text "No session limit on this plan" and no percentage. The row
adds no entry to `windows[]`. An older gateway sends no body, so the flag is absent.

When the gateway admin API is configured (`AIS_GATEWAY_ADMIN_URL` and
`AIS_GATEWAY_ADMIN_TOKEN`), the cluster gateway is the source of truth for
the identities it manages: its `GET /limits` rows replace the host-scan rows
of the same tool and identity (a stale gateway reading shows as `cached`).
Host rows the gateway does not cover stay unchanged, and an unconfigured or
unreachable gateway leaves the host scan as it is. The `tool` and `identity`
filters apply to both sources.

`tool: "gemini"` (provider `google`) has no wrapper or host registry. For Antigravity, the gateway reads `retrieveUserQuotaSummary`.
Each Antigravity window carries the 5-hour or weekly usage and reset time for one family of models.

For Google AI Ultra, the gateway reads the allowance for the given AIS account through the isolated OpenCode usage service.
The response carries `geminiUltra: { capturedAt, remainingPercent, resetAt?, modelShares?: [{ model, percent }] }`.
OpenCode reports one monthly allowance. It supplies no five-hour or weekly window for this account.
The card shows the used and remaining percentages. It lists model shares only when available.
Normal polling and `GET /api/limits?tool=gemini&identity=<name>&refresh=1` use the same reader.
When the gateway cannot verify a current allowance, the row carries `quotaUnknown: true` and a reason in `error`.
Times inside `geminiUltra` are epoch milliseconds. Each model percentage is its share of total usage so far.

The reset fields are `resetsAt` and `resetsAtMs`.
`extraUsage.label` carries the Google One AI credit balance from the last answers.
`holds` lists what rests now: `{ kind: "rate" | "quota" | "model_capacity", until, reason, model?, family?, replica? }`. `family` is the model family of a quota hold. Holds are in the memory of one gateway replica, and `replica` names it: another replica may not show the hold.
After a failed read, the row shows the last successful windows as cached and reports the reason in `error`.
If no successful reading exists, the row has `status: "unavailable"` and the reason in `error`.
The same rule applies when the quota read finds a blocked or dead login.
A dead login carries `loginRevoked: true` on both cached and unavailable rows.
The derived `agent-pool` row lists its members in `identity.swapPool.accounts`.
The display sets `active` using current windows, the default reserve and available credits.
An eligible member with unknown or stale usage is a fallback.
The display excludes dead logins and members with a hold that covers the whole member.
The gateway `GET /limits` row carries `poolMember` (true for a pool member, false for an identity that only a pinned app lists); an older gateway
omits it, and then the members come from the member store of the host, or the row lists none and says so. It carries no window of its own (`status: "unavailable"`, a reason in `error`): the figures are the members' rows.
It is added when the read has at least one member row and no identity filter, or `identity=agent-pool`. `GET /api/pools/usage` lists it as the pool `agent-pool` of tool `gemini`.

```jsonc
{
  "results": [ /* ToolLimitResult[] */ ],
  "cached": true,
  "fetchedAt": "2026-08-25T12:00:00Z"
}
```

Claude results carry every reset credit (`cedar_ember` grants) in
`manualReset.grants[]`: `{ id, label?, kind: "full"|"fable"|"other",
resetsLeft, usableNow, paused, endsAt? }`, plus `cooldownUntil?` and
`grantsCapturedAt` (when Anthropic last listed them). `availableCount` sums
`resetsLeft` over grants usable now and may be 0. Anthropic includes the list
only when the account is at or near a limit, so a read without it keeps the
last seen list with `stale: true` (ended grants dropped) instead of hiding it.
Per-model weekly windows appear as `week (<model>)`, e.g. `week (Fable)`.

`POST /api/limits/claude/:identity/resets/:grantId` spends one reset grant
with that identity's own OAuth token (org uuid from `GET /api/oauth/profile`,
then `POST /api/organizations/<uuid>/reset_rate_limits` with
`{ program: "cedar_ember", grant_id, request_id }`). Answers
`{ identity, grantId, result, resetsLeft?, cleared[], cooldownUntil? }` and
updates the cached grant list. Swap pools and retired identities are refused
(409); Anthropic refusals keep their status and reason. The console asks for
confirmation first.

Codex `manualReset` also carries `creditExpiries[]` (`{ id, label?, endsAt }`,
ISO) for each available reset credit, and `readAt` (ISO), the time the gateway
read that credit list from OpenAI. A stale list keeps the `readAt` of its own read.

### Widget panels

`GET /api/widgets` and `GET /api/widgets/<id>`

Read-only summaries for dashboards (the Headlamp widget panel API). Each panel
uses the same engine as the matching route in this file and adds no new data
collection. The main listener serves both routes behind the normal console
guard, like every other `/api` route.

`GET /api/widgets` answers `{ "version": 1, "panels": PanelInfo[] }`. A
`PanelInfo` is `{ id, title, description, plugin, link, refreshSeconds }`.
`plugin` is always `"AIS Console"`. `link` is a relative console path or an
empty string.

`GET /api/widgets/<id>` answers one `PanelModel`: `{ version: 1, id, title,
generatedAt, link, status, summary, stats[], rows[] }`. `status` is `ok`,
`warn`, `crit` or `unknown`. A `stat` is `{ label, value, status }`. A `row` is
`{ label, detail, value, fraction?, status, link?, group? }`, where `fraction` is 0 to 1. `group` is set on `gateway-usage` rows only: the consumer (app group) of the key. The `label` stays the key name. The field is additive, so the panel version stays 1 and a client that ignores `group` works as before.
An unknown id gives 404 `{ "error": "unknown panel" }`. A failing backend gives
502 `{ "error": "<short reason>" }`. The server caches each panel for its
`refreshSeconds` and runs one build for concurrent requests. Email-shaped and
token-shaped strings are masked. Output holds no file paths, command lines or
credential data. A panel never cuts its rows or stats and has no "Other"
group: every row and every stat shows at its real size.

| Panel id | Shows | refreshSeconds |
|---|---|---|
| `limits` | 5-hour, weekly, monthly and other windows per provider and identity (from `/api/limits`). Pools and retired identities are left out. Warn at 0.8, crit at 0.95. A failed read is a row with status `unknown`. | 300 |
| `identities` | Login state per identity (from `/api/auth`). Stats count logged in, expiring, expired and not logged in. Retired identities and swap pools are left out. | 300 |
| `agents` | Running agents, counted from the gateway session ledger (`gateway` of `/api/processes`; link `/dashboard`). The summary gives the count and the rule, for example `12 agents running (gateway sessions active in the last 10 min, plus one per app and account with model requests but no session id)`; `No agents running (...)` for none. A stat per provider. One row per running agent, so the row count is the total: `label` and `tool` the provider, `detail` `pool / account`, the account alone for a pinned agent, or `account (route unknown)`, `value` the age of the session; row fields `pool` (the AIS pool name, never the gateway app name: null for a pinned app, and null for a pool app whose pool name is unknown, and `route` tells these apart; when the provider has several live pools, the pool that holds the account that served the row, else the live pool names joined with `, `), `identity` and `activeIdentity` (the account that served the latest request; null when the route is unknown, so a reader shows the agent as not reported and never as direct), `identitySource` (`gateway-session`, or `gateway-ledger` for an agent with no session id, or `pod-idle` for a running agent pod that sent no request in the window: `activeIdentity` is null and `identities` is empty and `lastRequest` is `-`; a pool agent has `identity` null and the identity the pod started with in `sessionIdentity`, a pinned agent has it as `identity`), `identities` (accounts with turns and tokens), `app`, `provider`, `route` and `lastRequest`. When the admin cut its session list, each agent that `total` counts but the list lacks has a row with `identitySource` `gateway-truncated` and no pool or account. These rows stop at 200; the summary then says `rows capped: 200 of <total> agents listed`. The summary also ends with the `gateway.notes` of the count, joined by `; ` (for example a failed pod list or an unreadable app list). A `tables` entry "Agents" has one row per agent with the columns app, provider, pool, identity, tool, identitySource, accounts, age and lastSeen. No process of the console node is listed or counted. When the ledger cannot be read, the panel has status `crit`, the summary `Agent count unavailable: <reason>`, no stats and one row `Gateway sessions` with value `error`. It is never a count of 0. | 60 |
| `gateway-usage` | Gateway tokens per app and provider over 7 days (from `/api/gateway/usage`; panel link `/gateway-apps`, because the proxy owns `/gateway/`). Status `unknown` when the gateway is not configured. There is no `series`, because the source has no daily points. | 300 |
| `claude-swap` | Claude swap pool members with their highest 5-hour or weekly use (from `/api/claude-swap`). A member without direct usage takes the figure from the limits data of the same Claude identity, and the row detail names the window. Per-model windows are ignored. A member with no data is `unknown`, and the detail gives the usage status word. | 300 |
| `pools` | Pool members across all providers (Claude, Codex, Google One AI, and other pool-enabled providers) with their worst limit window from `/api/limits`. Each row carries `meta` (`pool`, `provider`, `tool`, `identity`, `active`, `allowed`) so dashboards can group by pool, provider, and identity. | 300 |
| `spend-guard` | Budget use per account (from `/api/spend-guard`). Rows carry identity names only. Status `unknown` when the scheduler is not running. | 300 |

There is no `errors` panel, because the console keeps no list of recent
errors.

#### Separate read-only listener

Set `AIS_WIDGETS_PORT` to start a second listener. It is off by default, so
`ais web` on a host does not change. It binds the same host as the main server
(`AIS_WEB_HOST`, `0.0.0.0` in the cluster). It shares the panel cache with the
main listener. It stops accepting requests when the main server drains or
stops.

- It serves `GET` and `HEAD` for `/api/widgets`, `/api/widgets/<id>` and
  `/api/widgets-health` (`200 {"ok":true}`) only.
- Every other path gives 404. Every other method gives 405.
- It has no auth and sends no CORS headers.
- The port must be a whole number from 1 to 65535 and must differ from the main
  port. An invalid value logs an error and starts no widgets listener. The main
  server still starts.

- The `Host` header must be an IP literal (v4, or bracketed v6, with an optional
  port), a loopback name or a vhost in `AIS_WEB_ALLOWED_HOSTS`. Any other `Host`
  gives 403 `{ "error": "host not allowed" }`. This stops DNS rebinding.

Exposure: no public route points at this port. In the cluster, any pod can
reach `podIP:port`. The main console port is already reachable the same way. The
output is masked read-only summaries. Kubernetes RBAC on `services/proxy` guards
Headlamp access through the API server service proxy:
`/api/v1/namespaces/<ns>/services/<svc>:<port-name>/proxy/api/widgets`.

#### Links

Headlamp cannot resolve console-relative paths. Set `AIS_WIDGETS_LINK_BASE` to an
absolute `http` or `https` URL (no credentials, query or fragment). A trailing
slash is removed. Then `link` is the base plus the console path, for example
`<base>/limits`. Without the variable, `link` is an empty string in the list, in
every panel and in every row. An invalid value logs an error and links stay
empty. The variable has no default.

#### Errors and caching

A 502 shows the reason only for failures the widget code names itself. Any other
backend error answers `{ "error": "<panel id> backend unavailable" }` and the
real message goes to the server log. A failed build is remembered for
`min(refreshSeconds, 60)` seconds. During that time the server serves the last
good model, and answers 502 only when no good model exists yet.

### Push notifications

The installed PWA subscribes for expiry reminders and pool alerts. The daemon sends one
Web Push (VAPID, aes128gcm) when an unspent Claude grant or Codex credit is 7
days from its end, again at 3 days and at 24 hours; each stage is sent once per
grant and recorded in `<push state dir>/reset-expiry-push.json`. The check runs hourly
through the shared limits scan, and only when a browser has subscribed. Swap
pool rows are skipped (their members carry the grants). `AIS_RESET_PUSH=0`
turns the reminders off; `AIS_PUSH_SUBJECT` sets the VAPID contact (default:
the subscribing page's https origin); `AIS_PUSH_TIMEZONE` sets the zone for the
deadline in the message (default `TZ`).

- `GET /api/push` -> `{ publicKey, subscriptions, resetExpiry: { running, lastCheckAt, lastError, lastSent } | null }`.
  Endpoints are capability URLs and are never returned.
- `POST /api/push/subscribe` `{ subscription: PushSubscriptionJSON }` -> `{ ok, subscriptions }`.
  https endpoints only; the request `Origin` is stored as the VAPID subject.
- `POST /api/push/unsubscribe` `{ endpoint }` -> `{ ok, removed }`.
- `POST /api/push/test` -> `{ ok, sent, removed, failed }`: a test notification to every subscription.
  Endpoints the push service answers 404/410 for are removed.
- `POST /api/push/reset-expiry/check` -> `{ ok, sent, status }`: runs the hourly check now (503 without the daemon).

The VAPID key pair (`push-vapid.json`) and subscriptions (`push-subscriptions.json`)
use mode 0600. Set `AIS_WEB_PUSH_STATE_DIR` to store push keys, subscriptions and
notification state on a persistent volume. The default is the Console state
directory. The Kubernetes example sets a separate push directory on its AIS
home mount. Browsers must subscribe again after a switch from an ephemeral store.

With subscribers, Console checks gateway pool usage every five minutes. A
fully observed window average of at least 90% is a crossing. Console alerts
for a crossing only when the gateway review says `available`: a reset credit is
ready to use. With `unsupported`, `no_credit` or `unavailable`, or with no
review, Console sends nothing and starts no episode. A reset that becomes
available later in the same stay above the threshold then gets its one alert.
Console keeps a "not available" review answer for 30 minutes before it asks
the gateway again, because a review makes live provider calls. It never keeps
an `available` answer. A failed review is asked again on the next check.
Console records the episode in `<push state dir>/pool-threshold-push.json`
before delivery and marks it `alerted`. Only an alerted episode gets a later
"below" or "reset verified" update. Console drops episodes from older state
files that lack the mark, and sends nothing for them.
All observed windows must have current readings to prove usage below 90%.
A verified reset can replace an alert while usage remains above the threshold.
The pool must fall below 90% before a new crossing. `AIS_RESET_PUSH=0` also
turns off these pool alerts.

An alert carries the `Use reset` and `Dismiss` actions. `Dismiss` closes the
notification. `Use reset` opens `/limits/pools/:tool/:pool?reset=1`, which the WebUI redirects to
`/identities/pools/:tool/:pool?reset=1`.
A notification tap opens the same review on iOS Home Screen installations.
The pool detail page shows the `Review reset` button only when the review says
`available`. `?reset=1` on a pool with no available reset opens no dialog:
the page removes the parameter (history replace) and shows "No reset is
available for this pool." After a failed review the page shows the error
with a `Try again` button. A reset attempt that Console confirms refreshes the
review, so the button does not stay on a spent credit.

`GET /api/limits/pools/:tool/:pool` reads the gateway's current review.
`POST /api/limits/pools/codex/:pool` takes `candidate` and `redeemRequestId`.
The candidate names the account and credit with their expiry and weekly reset
times. A changed selection requires a new confirmation. Console sends one
request after confirmation and the gateway records its attempt before the
provider POST. Both routes use the Console guard. The POST also requires
`X-AIS-Console: 1`.

### Gateway apps

`AIS_GATEWAY_STREAM_USAGE_INJECT=1` or `true` enables usage requests for buffered SubQ and Kimi OpenAI Chat Completions streams.
The default is off. The gateway adds `stream_options.include_usage=true` when `stream=true` and the client omitted the option.

All gateway reads and writes go through the gateway admin API server-side
(`AIS_GATEWAY_ADMIN_URL`, `AIS_GATEWAY_ADMIN_TOKEN` from `~/.secrets` or the
environment); the admin token never reaches the page. Reads time out after 15s.

`GET /api/gateway/usage?days=7` answers `{ configured, rows: [{ app, consumer, provider,
days, tokens }], error? }` (`app` is the key; `consumer` is its app group); `configured: false` means no admin URL and token.

`GET /api/gateway/apps` answers `{ configured, defaultReservePercent, apps[], consumers[],
error?, usageError? }`. Each app is one key: `name, owner, namespace, provider, style, consumer (stored, else derived from the name), defaultConsumer (the rule's result for the name, also when one is stored; the edit form shows it as a placeholder), pool? (pool keys only: the name that `GET /api/pools/usage` gives the pool of the provider, set by the console from the same registries; absent when the provider has no pool or more than one, because the stored target holds no name),
target ({ kind: "pin", identity } or { kind: "pool" }; a pool app uses every live pool member of its provider), models?,
dailyTokens?, reservePercent?, effectiveReservePercent, state, createdAt?,
lastUsedAt?, tokens[] ({ prefix, createdAt, expiresAt? }, newest first),
usage1d, usage7d` (usage is null when the usage read failed). Full tokens are
never listed: the gateway stores only prefixes and hashes.

`consumers[]` groups the keys: `{ name, keys[], providers[], usage1d, usage7d, lastUsedAt? }`, most used first (7 days),
then by name. Usage is the sum of the known key figures. It is null only when every key figure is null (the usage read
failed). Revoked keys are listed and count, because the admin `/usage` lists revoked apps: their tokens and `lastUsedAt` are in the sums. `lastUsedAt` is the newest key use.

`PUT /api/gateway/apps/:name` body `{ reservePercent?, models?, dailyTokens?, consumer? }`
(`consumer`: 1 to 64 characters, `[a-z0-9][a-z0-9-]*`) merges over the current app like `ais gateway app update`; `null` (or an empty
`models` list) clears a field. `consumer` cannot be cleared, only replaced: `consumer: null` answers 400. Answers the updated app.

`POST /api/gateway/apps/:name/rotate` runs the CLI's rotate path (kube Secret
`ais-gateway-<app>`, `~/.secrets`, registered Codex homes) and answers
`{ app, token, url, previousTokensExpireAt, messages[], deliveryError? }`. The
token appears in this response only. A failed delivery step still returns the
minted token with `deliveryError`.

`POST /api/gateway/apps/:name/revoke` revokes the app at once (final).

`POST /api/gateway/apps/product` creates a product pool app `<product>-<provider>` (owner order, 7 Dec 2026). Body
`{ product, provider, rotate? }`. `product` is 2 to 24 lowercase letters or digits; `agents` and `t3` are reserved.
`provider` is one of the gateway providers. The product must be in the deployment list `AIS_CONSOLE_PRODUCT_APPS`
(comma list); an unset or empty list refuses every product, and an unlisted product answers 403.
The app copies provider, style, namespace and pool target from `agents-<provider>` (409 when that app is missing or
revoked), and also its limits (`models`, `dailyTokens`, `reservePercent`), so it has the same access. It has the product
as consumer and the owner marker `ais-console-product`. It answers
`{ app, product, provider, style, target, consumer, state, token?, previousTokensExpireAt? }` with
`Cache-Control: no-store`. `state` is `created` (new app, one new token in `token`), `existed` (no token), `rotated`
(`rotate: true`: one new token, old tokens keep working for the overlap) or `recovered` (the app made by this route has no
usable token because the mint failed after the create: the call mints its first one). A mint that fails after the create
answers an error; repeat the same call to recover. Recovery waits until the app is older than 5 minutes (a younger empty app
answers 409 "retry"), so parallel first calls mint one token. Two parallel recovery calls after a failed mint, and two
parallel `rotate: true` calls, can each mint a token. The namespace may be the one of `agents-<provider>` or the pool
namespace. The token is
returned once. It is never logged, never written to a kube Secret and never written to `~/.secrets`. An existing app
without the owner marker, in another namespace or with another provider or target answers 409 and stays unchanged.
Bad input answers 400. Gateway 400 and 409 answers keep their status. The route needs a credential in EVERY mode
(host console and portable console): a loopback same-uid peer or an allowed vhost with no bearer answers 401, and so does
an app token. Accepted credentials: the console bearer, or the route-scoped credential. That is
`AIS_CONSOLE_PRODUCT_APPS_TOKEN` (at least 32 characters) or the gateway admin token of the console
(`AIS_GATEWAY_ADMIN_TOKEN`). The admin token is used only when AIS_CONSOLE_PRODUCT_APPS_TOKEN is unset. When that
variable is set but empty or shorter than 32 characters, there is no route credential and only the console bearer works.
The route-scoped credential grants nothing on any other route: those routes keep their own checks, including the loopback
and vhost shortcuts that need no bearer in non-HA mode. The `X-AIS-Console: 1` header is required. It also runs on the portable (HA) console. Each call writes one
audit line `product=<p> provider=<p> app=<name> result=created|existed|rotated|recovered`.

`POST /api/gateway/apps/ensure` creates the identity and pool apps that are missing (owner rule, 29 Nov). It uses the
console mutation guard. Optional body `{ provider?, identity? }` limits the run. It answers `{ at, created[], existing[],
failed[] }`. An entry is `{ name, provider, target }`; a failure is `{ provider, target, reason }`. No token appears in
the answer. It is safe to repeat: a target that has an active app under any name is `existing`. A gateway that is not
configured answers 503 and an unreachable one answers 502. `GET /api/gateway/apps` adds `ensureError` when the last
run failed or left a token undelivered (never when no gateway admin is configured). It adds `ensureNotes` (info texts, never an error) when this console has no kube access: T3 gets the token through `/apps/<app>/instance-token`, so the run creates such an app and mints no token. The run creates apps with the
gateway admin's create-only write: `PUT /apps/:name` with `If-None-Match: *` answers 201 for a free name and 409 for a
name that exists, active or revoked, and changes nothing. The same run happens after a sign-in, after
`PUT /api/gateway/pools/:tool/:pool/members/:member`, at console start-up and every 10 minutes.

### Gateway identities

`PUT /api/gateway/pools/:tool/:pool/members/:member` adds an existing Claude or Codex identity by canonical name. It uses the console mutation guard and a version-checked registry write. Repeating it returns `changed: false` without a write. It neither creates a login nor changes the active account. A missing pool or member returns 404; retired, nested, Bedrock or disallowed members and concurrent edits return 409.

`POST /api/gateway/identities/:tool` adds a login slot (an identity) for tool
`claude`, `codex`, `gemini` or `subq` through the gateway credential store (for `gemini` see "Gemini accounts" and for `subq` see "SubQ accounts" below). Body `{ name, label,
description?, pool? }`. `name` is a slug (lowercase letters, digits, single
hyphens) that no identity name or alias uses. `description` (for example an
email) stays in the store. `pool` names an existing swap pool of the tool: the
new identity copies the shape of that pool's members (config folder pattern,
Codex sign-in method) and joins its member list. Without `pool` it copies the
first other identity of the tool.

The route reads the tool's registry row from the store over the gateway admin
API (`/store/files`), adds the entry, and writes the row back with the version
check. It writes no host identity file and no host login file. The gateway and
console pick the entry up from the store on their own. Select Reauthenticate on its card
on the Identities page. It needs `AIS_GATEWAY_ADMIN_URL`,
`AIS_GATEWAY_ADMIN_TOKEN` and `AIS_GATEWAY_STORE_KEY` (environment or
`~/.secrets`).

Answers 201 `{ tool, identity, pool?, registryVersion }`. Errors: 400 bad body
or name, 404 no such pool or no registry in the store, 409 name taken or the
row changed during the write (retry), 502 gateway store failed, 503 gateway
admin or store key missing.

#### Gemini accounts

A Gemini (Google One AI, Antigravity) account is a name in the Gemini account registry. The registry is one row of the gateway
credential store (path `.ais/gemini/identities.json`, kind `derived`). The console writes it over the gateway admin API with a version
check. It is never a host file: a host mirror does not write it, and the host import does not carry it. Replica pods write the row into their own
home, so the gateway and the console judge eligibility from the same list.

- `POST /api/gateway/identities/gemini`, body `{ name, label, description? }`. The first call makes the row. Names that already hold a
  login join the row first (migration, idempotent), so no pool member drops out. `name` follows the rule above. `agent-pool` (the name
  of the derived pool) and a name or alias that the registry holds are refused, and so is a `pool` field: the account joins the
  `agent-pool` when it signs in. Answers 201 `{ tool: "gemini", identity, registryVersion }`. The entry holds no credential.
  Errors: 400 bad body, name, `agent-pool` or `pool`; 409 name taken or the row changed during the write (retry); 502, 503 as above.
- Then `POST /api/auth/login` with tool `gemini` and the name starts the Google sign-in. After it the account is a member of the
  `agent-pool`. `GET /api/auth` lists the account with state `missing` until it has a login.

#### SubQ accounts

SubQ (`subq`) is a gateway-only API-key provider: no CLI, no OAuth, no swap pool. A SubQ account is a name in the SubQ account registry,
one row of the gateway credential store (path `.ais/subq/identities.json`, kind `derived`), edited by compare-and-swap like the Gemini
registry. Its API key is a second row: `.ais/gateway-members/subq/<identity>/api-key.json` (kind `login`, account `subq/<identity>`, body
`{"apiKey": "..."}`). The store encrypts both. Nothing is written to a file in gateway mode.

- `POST /api/gateway/identities/subq`, body `{ name, label, description? }`. Answers 201 `{ tool: "subq", identity, registryVersion }`. The
  entry holds no key. A `pool` field is refused with 400 (SubQ has no swap pools). 409 for a taken name or alias.
- `POST /api/auth/subq-key`, body `{ identity, apiKey }`. Write-only: the answer is `{ "ok": true }` and never holds the key. The key is
  trimmed and stored as the login row above. Errors: 400 empty key or missing identity, 404 unknown identity, 409 retired identity, a pool
  or a console that is not in gateway mode, 502 the store refused the write (the key is then not kept anywhere).
- `GET /api/auth` lists one row per live identity with `toolName: "subq"`, `kind: "apikey"`, `fixable: ["subq-key"]` and state `missing`
  (no key yet) or `ok` (the `detail` holds a 12 character fingerprint of the key, never the key). Retired identities are not listed.
- `POST /api/identities/subq/:name/retire` tombstones the key row (`kind: "marker"`, body `{}`) and writes a `login-revoked.json` marker,
  so no key text stays in the database. `unretire` does not bring the key back.
- The gateway app of a SubQ account uses style `openai` and forwards `POST /chat/completions`, `POST /responses`, `GET /models` and
  `POST /systemone` to `https://api.subq.ai/v1` with `Authorization: Bearer <key>`. The body is never changed (SubQ Savant takes
  `temperature` omitted or `1`: the gateway adds none).

### Models

`GET /api/models` and `GET /api/models/{id}` show, for every identity and pool, the models the provider offers for the login (provider list),
the models each gateway app lists on `GET /<app>/models` (gateway list), and the difference. Both routes are read-only.
The console asks the gateway admin API (`GET /models-check`, query `provider` and `id`); the gateway computes the lists with the code of the real route.
It calls model list endpoints only, so it spends nothing. Each provider read has an 8 second limit, one read runs at a time per login, and the gateway keeps a run for 30 seconds.
After 60 seconds the provider reads that are not done show a `timeout` stage and the finished reads stay. Other work in a run (login, pool and store calls) has no own limit, so the gateway fails a run that is not done after 90 seconds with an error, drops it from its cache, and the next request starts a new run. An app over its daily token cap shows a 429 `route` stage, as the real route answers.
Without a gateway admin, both routes answer `{ "configured": false }`.

`id` is `<provider>.<identity>` for an identity and `pool.<provider>` for the pool of a provider that has a pool app. An identity key has no dot.
A bad `id` answers 400, an unknown one 404. `provider` on the index is one of `claude`, `codex`, `kimi`, `grok`, `zai`, `opencode`, `gemini`, `subq`.

The index answers `{ configured, generatedAt, rows: [{ id, provider, kind, name, members?, upstreamOk, upstreamCount, upstreamFailedStage?, apps, mismatches }] }`.
`mismatches` counts the apps whose list differs or fails (a revoked app is not counted). It counts a failed provider read once when the entry has no app to compare.
The detail answers `{ configured, generatedAt, entry }`:

```json
{
  "id": "zai.example-a", "provider": "zai", "kind": "identity", "name": "example-a", "fingerprint": "0123456789ab", "mismatches": 1,
  "upstream": {
    "ok": true, "models": ["glm-5.3", "glm-4.7"],
    "stages": [
      { "stage": "credential", "ok": true, "detail": "login found" },
      { "stage": "upstream", "ok": true, "detail": "the provider answered", "status": 200 },
      { "stage": "parse", "ok": true, "detail": "2 entries, 0 hidden, 0 without a name", "count": 2 }
    ]
  },
  "apps": [{
    "app": "app-example", "style": "anthropic", "state": "active", "target": "pin", "verdict": "app_error", "missing": [], "extra": [],
    "list": { "ok": false, "models": [], "stages": [
      { "stage": "credential", "ok": true, "detail": "login found" },
      { "stage": "route", "ok": false, "detail": "permission_error: forbidden", "status": 403, "errorClass": "forbidden" }
    ] }
  }]
}
```

Stages are `credential` (login found), `upstream` (the provider request: `status`, `errorClass`), `parse` (models in the answer), `union` (a pool: members that gave a list) and `route` (what `GET /<app>/models` answers).
`errorClass` is one of `credential`, `unauthorised`, `forbidden`, `not_found`, `rate_limited`, `server_error`, `timeout`, `network`, `bad_body`, `other`. `detail` is a fixed sentence or the provider's own error text, redacted and cut to 300 characters.
`verdict` is `match`, `diff` (`missing`: provider models the app does not list; `extra`: models the app lists and the provider does not offer), `app_error`, `upstream_error` (the provider list failed, so there is no comparison) or `revoked`.
A failure is a row with its stage. A failed read never becomes an empty list. `fingerprint` is the first 12 hex characters of the SHA-256 of the access token. The answer holds no token, header or login path.
The web page keeps `provider`, `diff=1` and `app` as query keys with history replace; the identity or pool is the path (`/models/<id>`).

### Usage

`GET /api/usage?tool=&identity=`

Same shape as `ais usage --json` (`usageResultsForJson()` output), plus a
trailing aggregate row per provider where applicable:

```jsonc
{ "results": [ /* UsageResult[] (provider-first) */ ], "generatedAt": "...",
  "cached": true, "stale": false, "lastError": "...", "lastErrorAt": "..." }
```

A `report.entries[]` item built from imported host history may carry the optional
`firstDay` and `lastDay` (`YYYY-MM-DD`): the first and last day that the history saw
the model. When one model comes from several host rows, the span covers all of
them. The day cube uses the span to place a model only on days inside it. Entries
from a live host scan have no span.

Retired identities stay in the report: their `identity` object carries
`retired: true` and the numbers come from local session data only. No live
call is made for them (no OAuth limits/extra-cost lookups, no AWS Cost
Explorer or Budgets), so a retired Bedrock identity reports local tokens and
the estimated cost with no `realCost` and never errors because its AWS
profile or account is gone. Breakdown results for them carry `retired: true`.

Each console shares one gateway read across the three reports for 60 seconds. An incomplete rollup expires after five seconds.
Gateway consoles read `/api/usage`, `/api/usage/series` and `/api/usage/projects` from one daily projection of active gateway requests.
The console requests all available dates. It uses the served calendar zone. Model and app filters select the same rows as project filters.
Unattributed spend, retired accounts and requests without a price remain visible. Never add imported snapshots to the active totals.
A missing gateway does not trigger a local scan in the cluster.

`/api/usage` is stale-while-revalidate. Once a scan
has succeeded, a request older than the server TTL returns the last-good
payload immediately with `stale: true` and starts one background refresh. A
failed refresh keeps serving the last-good payload and sets `lastError` and
`lastErrorAt` (both absent after a successful refresh). Only the first-ever
request waits for the scan, bounded by `AIS_TOKSCALE_TIMEOUT_MS` (default 10
minutes), so clients should allow at least 11 minutes for that cold request.

### Usage series (day cube)

`GET /api/usage/series?from=&to=`

The day cube for client-side filters. Gateway rows are exact. The per-day model split of host rows is an estimate (see the rules below). One row is one day of one provider,
identity, pool, app, consumer, model and source. A page filters and buckets the
rows itself, so a filter change needs no request. Only `from` and `to`
(`YYYY-MM-DD`, inclusive, both optional) are query keys. A bad day or `from`
after `to` is a 400. `/api/usage` stays as it is for the CLI-shaped table and
the TUI.

The cube is built from the same sources and the same merge as `/api/usage`, and
it uses the same cache and refresh path (SSE topic `usage-series`). A request
never scans a transcript or reads the ledger. The answer has a strong `ETag`
that follows the data, not the clock (`generatedAt` is not part of it). A
matching `If-None-Match` gets a 304 with no body. A client that sends
`Accept-Encoding: gzip` gets gzip. `Cache-Control` is `private, no-cache`.

The optional `counterEvidence` array contains fixed SubQ evidence for 2 to 5 December 2026 only.
Each record has `zone` (Asia/Bangkok), `day`, `provider` and `state`.
The `source` is `victoriametrics`, and the display value `sourceLabel` is `daily metric counters`.
The `observedOn` field gives the read date as `YYYY-MM-DD` (2026-12-06).
Records have nullable `observedUncachedInput` and can name an `observedModel`.
The states are `observed`, `no-series` and `no-usable-input`.
Only `observed` records carry an input count and can carry `observedInputEstimateUsd`.
This estimate uses the model's vendor list price for uncached input.
The `no-usable-input` record has a `note` that explains the missing input data.
The date bounds apply to the Bangkok day keys. Matching records take part in the ETag.
The records sit outside the cube columns and all usage totals.

```jsonc
{
  "generatedAt": "...", "zone": "Asia/Bangkok", "dayRule": "...",
  "from": "2026-03-02", "to": "2026-12-02",
  "noModelLabel": "(no model reported)",
  "modelRule": "...", "appRule": "...", "costRule": "...",
  "gatewayAppGrain": true,
  "segments": [{ "from": "2026-03-02", "to": "2026-05-31", "grain": "week" },
               { "from": "2026-06-01", "to": "2026-12-02", "grain": "day" }],
  "rows": 3,
  "dict": { "day": ["2026-12-01"], "provider": ["anthropic"], "identity": ["main"],
            "pool": ["agent-pool"], "app": ["t3-claude-main"], "consumer": ["t3"],
            "model": ["sonnet-x"], "source": ["gateway", "host"], "costKind": ["estimate", "real"] },
  "columns": { "day": [0], "provider": [0], "identity": [0], "pool": [0], "app": [0], "consumer": [0],
               "model": [0], "source": [0], "costKind": [0],
               "input": [10], "output": [5], "cacheRead": [0], "cacheWrite": [0],
               "reasoning": [0], "messages": [1], "cost": [0.02] },
  "errors": [{ "source": "host", "provider": "openai", "identity": "x", "message": "..." }]
}
```

- Columns are arrays of equal length (`rows`). A name column holds an index into
  its `dict` list. `-1` means null (`pool`, `app`, `consumer`, `model`). The day
  column indexes `dict.day`, which holds only the days of the answer.
- Provider and identity follow the provider-first rule (never grouped by tool).
  `provider` is the canonical usage provider, as in `/api/usage`.
- Gateway rows retain day, provider, account, model and app. The series aggregates over project labels, including the blank label.
  Stored source snapshots do not supply additional rows. Standalone clients can still supply local series data.
- A placeholder model id (`src/shared/model-id.ts`) never appears in
  `dict.model`. Its tokens stay in the rows, under `noModelLabel`, which a client
  leaves out of model filters. A row with no tokens, no cost and no messages is
  dropped.
- `costKind` keeps ESTIMATES and REAL spend apart. Every row today is an
  `estimate`. Provider-reported real spend (`realCost` on `/api/usage`) never
  enters the cube. A client must not add the two kinds in one column.
- `zone` is the IANA zone of every day key: the zone the host usage view and the
  gateway day rows both use. A week-grain row carries the Monday of its week.
- Size rule. When the all-time cube passes 200,000 rows, rows older than 180 days
  go out at week grain. `segments` lists each part with its `grain`. A client
  that buckets by day must treat a week row as one coarse bucket.
- `errors` holds one row per failed source: a failed per-day gateway read, a
  host source that failed or is still pending, and a source with no per-day
  split. A failure is never a zero row.

### Usage breakdown attribution

`GET /api/usage/breakdown` was removed on 3 Dec 2026 (owner decision). It read host files and the cluster console has no use for it.
The route answers 404. The Breakdown page of the web app and the Breakdown tab of `ais tui` read `GET /api/usage/breakdown/series`.
`ais usage breakdown [identity] [--tool=] [--days=30] [--json]` still reads the local logs directly and keeps the per-project rows.

All figures are ESTIMATES under one documented attribution rule (see
`src/cli/usage/breakdown.ts`): prompt-side tokens (input, cache read,
cache write) always sit on the `conversation` row, and output tokens split
evenly across the turn's tool calls. The logs record usage per model turn,
never per call, so nothing here is real billed spend. `projects` uses a
different rule: each usage event's FULL tokens (input, output, cache read,
cache write; no tool split) go to the project of the session's cwd, so the
project token sums equal the category sums. A cwd resolves by walking up to the
nearest real git dir (a `.git` directory holding `HEAD`, a worktree
`gitdir:` file whose `commondir` holds the shared config, or a bare mirror)
and reading the `origin` URL; a stray empty `.git` folder is skipped.
`source` is `missing` when the path does not exist on this host (for
example a removed task worktree): such a row takes `repo`/`org` with
`inferred: true` only when exactly one repo resolved in the same run has
the folder's name. `unknown` means the session recorded no cwd. Clients group `projects` by `path`, `repo` or `org`. Only claude and
codex produce rows; other tools return `unavailable` with a reason.

### Usage breakdown series

`GET /api/usage/breakdown/series?identity=&pool=&tool=&from=&to=&detail=&group=`

**Source.** With a gateway admin configured (the cluster console), the answer comes from the gateway ledger, rolled up by the
gateway pod (`"source": "gateway-ledger"`). No host collector and no file is read. Without a gateway (a plain host install) the
collector's rollup files answer, as described below (`"source": "transcripts"`). Both sources use the same keys. In ledger mode:
there is no `building` state (every identity is `ready`) and `complete` is true only when the rollup is rolled through today in its zone (else a note says it is catching up).
A failed admin read answers 502, never a partial answer; a gateway without the tool route answers 503 "gateway not yet updated". `zone` is the zone of the gateway rollup (`AIS_USAGE_DAY_ZONE` on the gateway pods, default UTC). Set it equal to the zone
of the usage cube. `toolDataFrom` is the first day with tool data (migration 0023 and later). Earlier days count under kind
`conversation` only. `attribution` and `notes` state the ledger limit: the ledger keeps the exact number of tool calls and the
DISTINCT tool names of each request, so per-name call counts are a lower bound. The total of tool calls is exact. The `identity` and
`pool` filters select ledger accounts (a pool selects its live members); `tool` is a provider name such as `claude` or `codex`.
The `usage-breakdown` topic carries the rollup revision in this mode.

Day rows of the same per-tool-call breakdown, for charts. It reads only the
collector's daily rollup files (`<cache>/usage/breakdown-daily/<key>.json`,
one per identity or pool folder). A request never scans or parses a
transcript. The `ais usage breakdown` command keeps its window and per-project rows;
this route has no 365 day cap.

The only other client besides the web page is the Breakdown tab of `ais tui`. It asks for `from=<30 days ago, UTC day>&group=identity,name`, sums the
days per (kind, name) for the selected identity, and shows `state`, `complete`, `source`, `toolDataFrom` and `notes` as they come. An identity that
is `building` or `missing` shows that state and no figures, never a zero. Every figure keeps its estimate label.

Query (all optional):

- `identity`: `<tool>.<name>` (the provider spellings `anthropic` and `openai`
  also work) or a bare name or alias. Repeat the key or use a comma list. It
  selects accounts only.
- `pool`: a swap pool, spelled like `identity`. It selects the pool's own
  folder AND the members' own folders.
- `tool`: `claude` or `codex`. Other tools have no per-call local data.
- `from`, `to`: inclusive `YYYY-MM-DD` days in the day zone below. Absent
  means no bound, so no `from` and no `to` is all time.
- `detail=1`: one row per MCP tool instead of one row per MCP server.
- `group`: comma list of `identity`, `name`, `model`. The default keeps all
  three. Rows always carry `day` and `kind`. A dropped dimension merges rows
  and its column and dictionary are absent. `group=` (empty) keeps day and kind only.

With no `identity` and no `pool`, the answer covers every claude and codex
account, every pool folder and every retired identity (their local history
stays). An unknown identity, an unknown pool, a bad day or `from` after `to`
answers 400.

Pooled sessions are written to the pool's own folder. They are counted on the
pool target (`kind: "pool"`) and are never split per member: the answer says so
in `notes`. Rows name their target through the `identity` column (index into
`identities`), so a page can show the pool target under the pool.

```jsonc
{
  "estimate": true,                     // always: every figure is an estimate
  "label": "ESTIMATES from local session logs. ...",
  "attribution": "Prompt-side tokens ... Output tokens split evenly ...",
  "generatedAt": "...",                 // newest rollup in the answer
  "zone": "Asia/Bangkok",               // day zone; absent when rollups disagree during a zone change
  "range": { "from": null, "to": null },
  "identities": [
    { "id": "claude.example", "tool": "claude", "identity": "example",
      "kind": "identity",               // identity | pool
      "members": ["..."],               // pool only
      "state": "ready",                 // ready | stale | building | missing
      "generatedAt": "...", "filesRead": 41,
      "filesRetained": 3,               // source files that are gone but still count (see below)
      "retired": true,                  // only for a retired identity
      "staleSince": "...", "filesBehind": 2,   // stale only
      "failedSince": "...",             // missing only
      "unpricedModels": []              // tokens with no list price are not in costUsd
    }
  ],
  "days": ["2026-01-02", "..."],        // ascending; the first day of each week or month when grain is coarser
  "kinds": ["conversation", "edit", "mcp", "tool", "web"],
  "names": ["conversation", "Bash", "mcp:chrome-devtools"],
  "models": ["(no model reported)", "claude-sonnet-5"],
  "columns": {                          // columnar: row i is column[i] of every array
    "day": [0, 0, 1],                   // index into days; -1 = undated event (all-time answers only)
    "kind": [0, 3, 0],                  // index into kinds
    "name": [0, 1, 0],                  // index into names (when group keeps name)
    "model": [1, 1, 1],                 // index into models (when group keeps model)
    "calls": [2, 1, 3],
    "input": [0, 0, 0], "output": [0, 0, 0], "cacheRead": [0, 0, 0], "cacheWrite": [0, 0, 0],
    "costUsd": [0.12, 0.03, 0.2]        // ESTIMATE in USD at chat list rates
  },                                    // "identity" (index into identities) appears when group keeps identity
  "rows": 3,
  "totals": { "calls": 6, "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.35 },
  "grain": "day",                       // day | week | month
  "truncated": false,
  "complete": true,                     // false while any identity is not ready
  "notes": ["Pooled sessions are written to the pool folder and counted on the pool. ..."]
}
```

States: `ready` has a current rollup. `stale` has a rollup that may lag: a
source file changed during both reads, a source file was unreadable, or the
last refresh failed (`staleSince`, `filesBehind`). The rows of a stale target
are still the last good sums. `building` has no rollup yet: the request leaves
one coalesced marker for the collector. Retired targets are built too, at the
lowest priority, and only read again when their files change. `missing` has no
rollup and its build failed (`failedSince`).

Recorded usage is never lost: a source transcript that no longer exists (Claude
deletes old ones after `cleanupPeriodDays`) KEEPS its contribution to the rollup
and is never read again (`filesRetained`). A source that is replaced (same path,
new content) updates its own cells. A file that moved to a new path with the same
device, inode, size and mtime replaces its retained entry. So an all-time answer
never shrinks. After a zone change the retained cells keep the day keys of the
old zone, because their events are gone.

Size cap: an answer holds at most 100,000 rows. Past that the days coarsen to
weeks (Monday start), then months (`grain`, `days` then hold the first day of each
bucket). A week or month bucket can start before `from`: it holds only the days
inside the range, but its label is the first day of the bucket. If
months still pass the cap, the most expensive rows are kept and `truncated` is
true. `totals` always cover everything in range.

The answer carries an `ETag` and `Cache-Control: no-cache`. A matching
`If-None-Match` answers 304 without building the body. The `usage-breakdown`
event (see Console events) tells the page when to revalidate. The ETag follows
every selected rollup file (inode, size and times), the status file, the query
and the row cap.

Day keys use the usage snapshot's zone rule: the zone Tokscale buckets in (its
`scanner.bucketTimezone`, when Tokscale accepts it), otherwise the host's local
zone. A zone change rebuilds the rollups from the projection cache. The
attribution rule is the one of the section above, and `kind` and `name` follow
its rows (`mcp:<server>` for a server, the raw `mcp__<server>__<tool>` name
with `detail=1`). One difference from `ais usage breakdown`, for Codex only: when a
turn's call falls inside the command's window edge but its token event does
not (or the reverse), the command gives that output to the conversation
row, while the rollup, which has no window, always gives it to the tool. Over
all time the two agree. A rollup counts the files that exist: a deleted
transcript leaves the rollup at the next collector refresh. Cost is priced when
the collector assembles a rollup, so a pricing change shows after the next
change in that target's files.

### Usage per project

`GET /api/usage/projects`

Per project, repository and org usage for the Projects, Repos and Orgs tabs. Two sources, named in the answer:

- **`source: "gateway-ledger"`** (a console with gateway admin credentials: every cluster console, and a host install that holds them, as for Breakdown). All time requests all available days in the served report zone. Session queries cover up to 367 days each. `truncatedBefore` gives the oldest day when the response reaches its row limit. The rows come from the daily project rollup
  of the gateway database (`GET /usage/projects/daily`, see below). The host file is never read there. The answer is
  `{ source, complete, projectDataFrom, generatedAt, zone, truncatedBefore?, rows }`. `complete` is true once a full rollup pass reached
  today. `projectDataFrom` is the first day with a reported project (`null` when none yet): the tabs say "Project data starts on <day>".
  Before the rollup has run once the answer is `rows: []` with `complete: false`. A gateway without the route answers 503, any other
  failed read 502, and a cluster console with no gateway admin 503. None of them falls back to the host file.
- **`source: "file"`** (a host install with no gateway admin). The old behaviour: the host collector builds
  `<cache>/usage/projects.json` after each refresh cycle and this endpoint only reads it. Before the first cycle it answers
  `{ "source": "file", "pending": true, "rows": [] }`.

A row's label comes from the request header, else the session record, else the transcript archive (by session id, else by account and hour when one project is left), else it is empty ("no project reported"). The order is in `docs/agents/gateway.md` ("Transcript archive rule"). It never changes the totals.

Ledger rows hold a repository label and never a folder:

```jsonc
{
  "source": "gateway-ledger", "complete": true, "projectDataFrom": "2026-12-02", "zone": "Asia/Bangkok", "generatedAt": "2026-12-03T05:00:00.000Z",
  "rows": [
    { "path": "", "project": "acme/widget", "repo": "acme/widget", "org": "acme", "source": "ledger",
      "provider": "claude", "identity": "work", "tool": "", "date": "2026-12-02",     // day in the rollup zone
      "cost": 1.23, "input": 1000, "output": 200, "cacheRead": 5000, "cacheWrite": 300,
      "messages": 12, "lastMs": 1762850000000, "unpriced": 1 },
    { "path": "", "project": "", "source": "ledger", "provider": "codex", "identity": "work", "tool": "", "date": "2026-12-01", "cost": 0.4,
      "input": 10, "output": 1, "cacheRead": 0, "cacheWrite": 0, "messages": 2, "lastMs": 1762800000000 }
  ]
}
```

`project: ""` is "(no project reported)": requests from before the project column, and from tools that send no project (see
`docs/agents/gateway.md`, "Project label"). `org` is the label without its last segment. `cost` is an ESTIMATE: the sum of the known request
costs; `unpriced` counts requests with tokens and no price, whose cost is missing (never counted as zero). `messages` is the number of served
requests. Only served requests (`status = ok`) count. Clients filter by `provider`, `identity` and `date`. The file source keeps its old shape:
one row per workspace, day, provider and identity, with `path`, `repo`, `org`, `host`, `source` (`git`, `plain`, `missing`, `unknown`),
`inferred`, `tool`, `date` (local day), the cost and token fields, `messages` and `lastMs`; swap pool batches go to the member active at each
message, and Claude workspace keys are decoded by walking the host filesystem.

### Sessions source

`GET /api/sessions/tree` and `/api/sessions/transcript` read one of two sources. `GET /api/status` names it in
`sessionsSource`.

- `files` (a host install): the identity folders of the machine, as described below.
- `store` (a cluster console, the same switch as `gatewayOnly`: `KUBERNETES_SERVICE_HOST` set, or `AIS_USAGE_COLLECTOR_MODE=gateway`):
  the transcript archive (Postgres index and object store, see "Transcript archive"). The routes never scan a folder. Each read has a
  deadline of 6 s (12 s for a transcript) and a 4 s Postgres statement timeout. Agent pods write their transcripts on their own nodes, and
  the shipper (the `ais-transcript-ship` DaemonSet) moves them into the archive.
  - `GET /api/sessions/tree` answers the tree envelope (below) built from the archive index, newest 1000 sessions of the window, with
    `source: "store"`, `available` and, when false, `reason`. No data is `200` with `available: false`, never a 500. `reason` says
    "no transcript shipper has reported yet" when no node reported, the missing settings when the archive is not configured, or that the
    store did not answer in time. A subagent id `<session>/<agent>` is a child of its session. `title` is the last part of the project
    key (or the short session id), `cwd` is null and `messageCount` is absent. `active=1` keeps sessions with an event in the last 15 minutes.
  - `GET /api/sessions/transcript` finds the newest archived copy by `tool`, `identity` and `id` (no node needed) and answers the same
    `transcript` object as the file reader, with `source: "store"`. An unknown tool, identity or id is a `404`. Tools with no normaliser
    (not Claude or Codex) are a `404` that names the archive list. No archive settings is a `503`. A part that fails its checks is a `502`.
    A store that does not answer is a `504`.

On a host install an identity that no registry holds is a `404` on both the tree and the transcript route (before: `400` on the tree and
`500` on the transcript), and a scan that fails keeps its own status, also on a repeated request (a timeout is `504`). The web page and `ais tui`
show the message of any non-2xx answer and read no status code.

### Sessions

`GET /api/sessions?cwd=&tool=&identity=` was removed on 3 Dec 2026 (owner decision). It read host files, took about 10 s and
returned nothing in a pod. The route answers 404. The Sessions tab of `ais tui` reads `GET /api/sessions/tree`. `ais resume --json`
still lists resumable sessions for one directory from the CLI.

### Agent sessions of every node

`GET /api/sessions/gateway?days=7&active=1&provider=&identity=`

Active and historical agent sessions from the gateway session ledger (admin
`GET /usage/sessions`), from every node. The folders of the console pod hold no
transcript of an agent that runs in another pod, so the ledger is the list. `days` is the
lookback (default 7, clamped to 1 to 30). `active=1` keeps the sessions with a request in
the agent window (`rule`, 10 minutes, the same window as the running-agent count). The list holds sessions with an id only. An agent with no session id is in the running-agent count of `/api/processes` and not in this list.
`provider` and `identity` take comma lists (`provider=claude,codex`,
`identity=claude.alice,bob`). A session matches when its provider is in the list and the account that
served its latest request, or any account that served it, is in the list. An entry of `identity` is a bare
account name or a tree token `<provider>.<name>`. One value is a list of one, so old addresses still work.

```jsonc
{
  "sessions": [                      // newest request first
    {
      "sessionId": "6cc07c23-4501-42cb-ba6e-3c14d864219e",  // the id the tool sends to the gateway
      "app": "agents-claude", "provider": "claude",
      "identity": "alice",           // the account that served the latest request
      "identities": [{ "identity": "alice", "requests": 4, "firstSeen": "...", "lastSeen": "..." }],
      "client": "claude-cli",        // or null
      "startedAt": "2026-11-30T01:28:00.000Z",
      "lastRequestAt": "2026-11-30T01:58:00.000Z",
      "requests": 4, "failedRequests": 1,
      "active": true,
      "transcript": { "status": "not-served", "node": null, "note": "transcript on node unknown node: not served yet" }
    }
  ],
  "total": 1, "activeCount": 1, "truncated": false,
  "days": 7, "rule": "gateway sessions active in the last 10 min",
  "error": null,                     // set, with total null and no sessions, when the ledger cannot be read
  "asOf": "2026-11-30T02:00:00.000Z"
}
```

The answer is HTTP 200 also when the ledger fails, so a client shows the `error` and never an
empty list.

**Transcript.** The transcript of an agent session is a file on the node of its agent pod. The
console does not serve it in this release. Every row has `transcript` with `status`
`not-served`, `node` (the node when the ledger names one, else `null`) and `note`, exactly
`transcript on node <node>: not served yet` (`unknown node` when `node` is `null`). The gateway
admin does not report a node today; the console reads an optional `node` string on a session
when the admin sends one. The WebUI does not print this note on every row: it joins each row to
`GET /api/transcripts/sessions` by session id and shows a link to the archived copy, or says once above
the table why no transcript can be read.

### Session trees

`GET /api/sessions/tree?tool=&identity=&days=30&active=1`

Clients: the Sessions page of the web app and the Sessions tab of `ais tui`. Both default to `active=1` and poll every 30s. The TUI sends
`?active=1` with no `days`, waits 45s at most, keeps one request in flight and shows an HTTP error with its status. The tab lists
roots newest first with subagents indented under their parent, and a slice with no nodes and no `error` shows no header.
A scan of 30 days or more over every identity can pass the 120s scan ceiling and answer 500 on a cluster console: do not use it as a default.

What-spawned-what: parent/child links between sessions and the subagent
threads/sidecar agents the tools record locally. Heavy JSONL/SQLite reads
run in the isolated scan worker; results are cached server-side (15s).
`tool` and `identity` are optional: unscoped requests scan EVERY registry
identity of EVERY tool (this is the heavy case; scope when you can).
`days` is the lookback window (default 30, minimum 1); sessions whose last
local activity is older drop out.
`active=1` (additive, default off) returns only sessions whose transcript file
changed within the last 15 minutes; `days` is then ignored. The mtime check
runs before any JSONL/SQLite is parsed, so the scan touches only a handful of
files. A subagent whose parent is not itself active renders as an orphan root
(see below). Results are served stale-while-revalidate: a cached result older
than the TTL is returned immediately and refreshed in the background.

```jsonc
{
  "tools": [                        // one entry per (tool, identity) scanned
    {
      "tool": "claude",
      "identity": "work",
      "nodes": [
        {
          "id": "9b6f...",          // opaque handle; pass verbatim to the transcript endpoint
          "tool": "claude",
          "identity": "work",
          "title": "Fix the session tree",  // <= 72 chars, never empty
          "cwd": "/home/user/Projects/acme",  // null when the tool records none
          "startedAt": "2026-09-12T08:00:00.000Z",
          "updatedAt": "2026-09-12T09:14:00.000Z",
          "inProgress": false,      // transcript file modified within the last 60s
          "messageCount": 412,      // only when cheaply available; absent != 0
          "depth": 0                // recomputed within this response (see below)
        },
        {
          "id": "9b6f.../a8e84a5f8e0625282",  // claude subagent: "<parentSessionId>/<agentId>"
          "parentId": "9b6f...",
          "agentName": "a8e84a5f8e0625282",   // codex nickname / kimi agent dir / claude agentId
          "tool": "claude",
          "identity": "work",
          "title": "SYNTHETIC_FIXTURE subagent task",
          "cwd": "/home/user/Projects/acme",
          "startedAt": "2026-09-12T08:01:00.000Z",
          "updatedAt": "2026-09-12T08:05:00.000Z",
          "inProgress": false,
          "depth": 1
        }
      ],
      "unavailable": undefined      // set (with reason) ONLY for tools with no tree support
      ,"error": undefined           // partial read failure; other slices unaffected
    }
  ],
  "generatedAt": "2026-09-12T09:20:00.000Z",
  "days": 30
}
```

Contract notes (the WebUI codes against these):

- Node `id` forms: claude subagents are `"<parentSessionId>/<agentId>"`,
  kimi subagents are `"<sessionId>/<agentDir>"` (e.g. `session_.../agent-3`);
  every other tool (and every root) uses the tool's native session/thread
  id. Treat ids as opaque and pass them back verbatim.
- `parentId` references a node in the SAME (tool, identity) slice. A child
  whose parent fell outside the `days` window (or whose parent record
  vanished) keeps its `parentId` but renders as a ROOT: `depth` is 0 and
  no node with that id exists in this response (orphan). Cycles terminate
  at depth 0.
- `inProgress` is the 60-second file-mtime heuristic (crush:
  `sessions.updated_at`); it is best-effort by design.
- Per-tool support: claude (subagent sidecar files), codex
  (`parent_thread_id` rollout threads, incl. guardian-review threads),
  kimi (`agents/<dir>` wire files), crush-backed zai
  (`sessions.parent_session_id`, provider-scoped), pi and grok are FLAT
  (the tools record no parent links; all nodes are roots); opencode
  answers `unavailable` ("no session tree reader implemented").

### Session transcript

`GET /api/sessions/transcript?tool=&identity=&id=&tail=500`

One session's normalized transcript for the chat view. All four parameters:
`tool` and `identity` select the registry identity (required; they come
from the tree), `id` is the node id from the tree (required), `tail` caps
the returned turns (default 500, hard cap 2000, minimum 1). Cached
server-side for 4s so a 2-3s poll of an in-progress chat stays cheap while
still picking up appended lines (every read streams to the file's current
end; the cache only bounds re-read cost, it never pins old content beyond
the TTL).

```jsonc
{
  "transcript": {
    "session": {
      "id": "9b6f...", "tool": "claude", "identity": "work",
      "title": "Fix the session tree",
      "cwd": "/home/user/Projects/acme",
      "startedAt": "2026-09-12T08:00:00.000Z",   // optional per tool
      "updatedAt": "2026-09-12T09:14:00.000Z"
    },
    "turns": [                        // chronological, tail-weighted (newest kept)
      { "role": "user",      "text": "SYNTHETIC_FIXTURE please run the tests", "atMs": 1788253200000 },
      { "role": "tool",      "text": "42 passing",  "toolName": "Bash",
        "argsPreview": "{\"command\":\"bun test\"}", "atMs": 1788253205000 },
      { "role": "assistant", "text": "SYNTHETIC_FIXTURE all green", "atMs": 1788253207000, "tokens": 120 }
    ],
    "totalTurns": 412,               // the WHOLE session, including tail-dropped turns
    "truncated": true,               // turns were dropped from the front (totalTurns > turns.length)
    "inProgress": false
  },
  "cached": false
}
```

Errors: `400` missing/unknown tool or parameters, `404` when the session
id does not exist (or its store vanished), `504` when the scan child
overruns its deadline.

With `AIS_SESSIONS_SOURCE=db` (or `auto`, see `docs/agents/gateway.md`) Claude and
Codex transcripts come from the session store. A session that fits the 4 MiB
read window gives the same payload as the file reader. A larger session
decodes its tail only: `truncated` is `true`, `totalTurns` counts the turns of
that window, and `session` takes title, folder and times from the index. A
part that fails its integrity check answers `502`. When `AIS_SESSIONS_SOURCE` is
unset, the default is `db` if all database, object store and age settings are
present, and `files` otherwise. Set `AIS_SESSIONS_SOURCE=files` to force host
files.

Contract notes:

- Roles: `user`, `assistant`, `tool` (ONE tool invocation: `toolName` +
  `argsPreview` = the call, `text` = its result; an in-flight call has an
  empty `text`), `system` (rare; leading system prompts and claude's
  informational notices only).
- Normalisation rules: assistant thinking/reasoning content is NEVER a
  turn; codex's synthetic `<environment_context>` user messages are
  skipped; claude's `isMeta` entries contribute tool-result fills only;
  bookkeeping lines (titles, token counts, mode changes) are skipped.
- `text` is capped at 2000 chars and `argsPreview` at 400 per turn
  (trailing ellipsis); `atMs` (epoch ms) is present only when the tool
  records per-entry times (grok records none); `tokens` (input+output)
  only where the tool records per-message usage (claude, pi).
- Per-tool support matches the tree (claude, codex, pi, grok, kimi, zai);
  opencode answers `400` with an honest "no reader" message.

### Transcript archive

Sessions of every agent node, past and live, read from the Postgres index and the HoardDB object store (never from a local folder),
joined with the gateway ledger. Design: `docs/agents/gateway.md`, "Transcript archive". All routes need the console guard, send
`cache-control: no-store`, and are read only.

Every archive read has a 6 s deadline (12 s for a transcript): a store that does not answer is a `504` and not a long wait.

`GET /api/transcripts/status`

```jsonc
{
  "enabled": true,                  // false when the console has no archive settings
  "missing": ["AIS_TRANSCRIPT_READ_ACCESS_KEY_ID"],   // only when enabled is false: variable names, never values (no fallback to the shipper write key)
  "nodes": [
    {
      "node": "node-a",
      "filesTotal": 4000, "filesShipped": 120, "bytesTotal": 912345678, "bytesShipped": 31234567,
      "filesDiverged": 0,           // sessions with a newer generation after a rewrite
      "failures": 2, "lastError": "object store put failed (EIO)",   // class and code only
      "lastShipAt": "2026-11-30T03:10:00.000Z", "lastScanAt": "2026-11-30T03:10:20.000Z",
      "importComplete": false,
      "importLabel": "import 120 of 4000 files"   // null once importComplete is true
    }
  ],
  "generatedAt": "2026-11-30T03:10:30.000Z"
}
```

`GET /api/transcripts/sessions?tool=&identity=&node=&detectedProject=&days=30&limit=200`

All filters are optional. `detectedProject` matches `ais_transcript_file.detected_project` exactly. `days` 1 to 3650 (default 30) keeps the sessions whose last event (else last ship) is in the window. `limit`
1 to 1000 (default 200). Newest first. One row for each node, tool, identity, project key and session id: the newest generation. Answers
`503` when the archive is not configured.

```jsonc
{
  "enabled": true, "days": 30,
  "sessions": [
    {
      "node": "node-a", "tool": "claude", "identity": "work",
      "projectKey": "-srv-example-repo",          // "_" when the tool has no grouping (codex, kimi)
      "sessionId": "9b6f...",                     // a Claude or Kimi subagent is "<session>/<agent>"
      "generation": 0,                            // 1 and above after a rewrite
      "bytes": 123456, "parts": 3,
      "firstEventAt": "2026-11-30T02:00:00.000Z", "lastEventAt": "2026-11-30T03:09:00.000Z", "lastShippedAt": "2026-11-30T03:10:00.000Z",
      "divergedGenerations": 0,
      "detectedProject": "example-org/example-repo", // null when not detected
      "parentSessionId": null,                    // ais_session_file.parent_ref, else "<parent>" prefix of "<parent>/<agent>"
      "title": "Fix parser",                      // from ais_session_file when present, else null
      "model": "claude-opus-5-5",                 // from ais_session_file when present, else null
      "ledger": {                                  // null when the gateway ledger holds no served request for this session id
        "provider": "claude", "app": "pool-a", "activeIdentity": "work",
        "turns": 12, "tokens": 3456,
        "estCostUsd": 1.5, "estimate": true,       // an ESTIMATE from the ledger, never a provider bill
        "firstTs": "...", "lastTs": "..."
      }
    }
  ],
  "nodes": [ /* the same node rows as /status */ ],
  "generatedAt": "..."
}
```

`GET /api/transcripts/transcript?node=&tool=&identity=&project=&id=&generation=&tail=500`

`node`, `tool`, `identity`, `project` (the `projectKey`) and `id` (the `sessionId`) are required and come from the sessions list. `generation`
is optional (default: the newest). `tail` 1 to 2000 (default 500). The answer is the same `transcript` object as `/api/sessions/transcript`
for Claude and Codex (`session`, `turns`, `totalTurns`, `truncated`, `inProgress`). Other tools answer `transcript: { raw: [...lines], session,
truncated }`. A session larger than the read window (4 MiB by default) returns the newest part: `archive.windowed` is `true`,
`truncated` is `true`, and `totalTurns` counts the window only. Every part is age encrypted in the store: the console checks the stored hash,
decrypts, and checks the plain length and hash before it decodes a line. A part over 32 MiB (plain) is refused with a 502, never decoded.

```jsonc
{
  "transcript": { /* as above */ },
  "archive": { "node": "node-a", "generation": 0, "bytes": 123456, "parts": 3, "windowStart": 0, "windowed": false,
               "lastShippedAt": "...", "ledger": { /* as in the list, or null */ } }
}
```

`GET /api/transcripts/part?objectKey=<key>` or `GET /api/transcripts/part?fileId=<id>&startOffset=<n>`

Returns the decrypted plain JSONL bytes of one archived part with `Content-Type: application/x-ndjson; charset=utf-8` and
`Cache-Control: private, no-store`. Enforces a fail-closed principal gate configured by `AIS_TRANSCRIPT_AUTH_USER_HEADER`
(default `x-auth-user`) and `AIS_TRANSCRIPT_AUTH_ALLOWED_USERS` (comma-separated allowed principals). If `AIS_TRANSCRIPT_AUTH_ALLOWED_USERS`
is unset or empty, or if the request header is missing or not in the allowed set, the route returns `404` (`{ "error": "not found" }`)
with `Cache-Control: private, no-store`. Rejects non-JSONL formats (such as SQLite snapshots) with `400` (`{ "error": "not a jsonl transcript" }`).
Enforces `MAX_PART_PLAIN_BYTES = 32 MiB`, `MAX_PART_STORED_BYTES = 34 MiB`, `ARCHIVE_STATEMENT_TIMEOUT_MS = 4 s`, SHA-256 verification,
age decryption and gunzip.

`GET /api/transcripts/raw?fileId=<id>` or `GET /api/transcripts/raw?node=<n>&tool=<t>&identity=<i>&project=<p>&session=<s>[&generation=<g>]`

Streams the full decrypted plain JSONL transcript for one archived session generation with `Content-Type: application/x-ndjson; charset=utf-8`
and `Cache-Control: private, no-store`. Enforces the same fail-closed principal gate as `/api/transcripts/part` (`404` when unauthorised).
When `generation` is omitted, selects the highest generation for that session. Rejects non-JSONL files with `400`. Verifies part contiguity
and full coverage up to `shipped_bytes` before streaming, then decrypts and streams one part at a time in `start_offset` order without
buffering the whole session in memory and with no whole-session byte cap. Metadata queries are bounded by `ARCHIVE_STATEMENT_TIMEOUT_MS = 4 s`
and the 6 s list deadline; once streaming begins, the 12 s buffered transcript deadline does not abort the stream. Each part still enforces
`MAX_PART_PLAIN_BYTES = 32 MiB` and `MAX_PART_STORED_BYTES = 34 MiB`.

Errors: `400` a required parameter is missing or not valid, or the target is not a JSONL transcript, `404` the principal is not allowed (raw decrypt routes) or the session/part is not in the archive, `502` the object store did not answer, a part
object is missing or damaged, or a part failed its length or SHA-256 check (the answer never carries text), `503` the archive is not configured.

### Project attribution diagnostics and app default project

`projectRecovery.nestedClaudePreview` compares the current and proposed folder rules for up to 12 unresolved Claude session-days.
It reports the number scanned, newly resolved session-days, new conflicts and the affected blank ledger rows, tokens and estimated cost.
A true `truncated` flag limits these totals to the sample. A null result means the scan failed.
A blank ledger row can already have a project in the daily report. Do not subtract these costs from the report.

- `GET /usage/projects/diagnostics` (gateway admin) and `GET /api/usage/projects/diagnostics` (console): read-only, bounded counts. They hold
  `unattributedByMonthSource` (at most 100 buckets by month, source `tr`/`hh`/`live`, provider, identity and app, plus complete monthly
  totals), `historyPublication` (see below), `transcriptFileStats`, `historicalFileStateStats`, `historicalSessionStateStats` (session archive state by status, error, project known and attribution version), `projectRecovery` (the historical recovery pass: `version`, `stateVersion`, `doneThrough`, counts by month, provider and category with `sessionDays`, `rows`, `unpricedRows`, `nonbillableRows`, `tokens` and `estCostUsd` (`recovered`, `ambiguous_evidence`, `parent_uncorroborated`, `no_session_record`, `no_folder_evidence`, `folder_not_attributable`, `no_session_key`, `unsupported_key`, `nonbillable`, `compressed_chunk`, `pending`, `timed_out`, `host_history_only`; the categories of a month add up to its blank or recovered rows), `compression` and `reconciliation` against a live recount; aggregates only), `postRollupUnattributed` (+ monthly totals, from the rolled-up table), `unpricedByProviderModel` (the top 20 `(provider, model)` pairs of rows with tokens and no price, with `requests` and `tokens`: the models still to price), `archiveCoverageByMonth` (transcript and session file counts by month, tool and project known) and `liveCutoffs` (a failed or timed-out cutoff query sets `liveCutoffs.error` and never drops the other parts; live cutoffs ignore `e2e-*` and `smoke-*` apps and
  requests that are not `ok` or have no usage). Both historical state lists report `partial` with error `oversized_record` and a
  `skippedRecords` count when the archive importer found oversized records. They never hold a project name or a secret. `503` without a gateway database.
  `retainedComparison` compares the first retained replacement batch for each day, provider, identity and client with the current report in the same zone.
  It groups previous and current unattributed spend by provider and comparison result.
  `balanced` requires equal requests, unpriced requests, all four token counters and cost to six decimal places.
  For balanced groups, `increasesUsd` and `decreasesUsd` measure gross changes in unattributed cost separately.
  `singleProjectLoss` counts groups with a known account, one changed named project and exact cost balance.
  The blank project must gain requests, priced requests, tokens and cost. No token counter or unpriced count can decrease.
  These aggregate differences guide investigation. They do not identify requests or authorise changes to project assignments.
  `different`, `retained_only` and `current_only` keep incomplete comparisons visible. A missing side has null spend.
  The journal records changed rows only. These groups cannot prove an individual request's project or reconstruct a complete earlier report.
  An unavailable comparison returns null.
  `historyPublication` reports `paused`, `requiredVersion`, `snapshotSources`, `staleSources`, `missingSources` and `blockedAccounts`.
  Stale inputs have no matching published generation, version or watermark, or have blocked accounts.
  Missing sources have published state but no stored input. The batch count includes each blocked account once.
  During a pause, `coverage` reports active historical snapshot rows, uncovered rows and accounts, and the number of snapshot time zones.
  `coverage.gaps` groups uncovered rows by provider and reason. Reasons include account, key, suffix, day, model and modelSpan.
  With one zone, `coverage.bedrockEvidence` counts priced Bedrock account days and those with a matching direct Codex project split.
  `unverifiedModelDays` counts account days with a model outside its stored date range or without a stored token day.
  This count can include fallback dates outside the priced day count. A single such model prevents a match for the entire account day.
  The comparison excludes registry aliases, live cutoffs and transcript debits. It cannot authorise publication.
  A failed check returns null. A missing control row gives a null pause state. Registry availability requires a separate check.
- `GET /usage/projects/retained-sessions` (gateway admin) and `GET /api/usage/projects/retained-sessions` (console) return `zone` and aggregate `rows`.
  This independent read has a separate timeout. A failed scan returns an error. It cannot delay the diagnostics request.
  The preview checks single-project losses against active live requests. It excludes groups with an earlier blank row from session matching.
  Each group must match requests, unpriced counts, four token counters and cost exactly. Unmatched amounts remain visible as `unmatched_balance`.
  Each unmatched row gives the first failed check in `mismatch`. The preview excludes `prior_blank`, `historical_import` and `mixed_sources` groups.
  Each blank app and model combination must balance separately. One failed check rejects the whole group.
  The preview applies the daily rollup rules to stored project labels on both requests and session evidence.
  The preview reports `extra_live_requests` or `fewer_live_requests` relative to the daily blank count.
  The excess raw blank movement of an extra group can equal the named daily growth over stored labels on the same day, provider, account, client, app and model.
  All seven counters must balance exactly on active billable rows: requests, unpriced, four tokens and cost. Then `extra_live_requests_offset` replaces `extra_live_requests`.
  Any other result stays `extra_live_requests`. Neither value makes a group eligible, names a project or states a cause.
  Opposing differences across apps or models give `mixed_request_counts`. Equal counts with different unpriced counts give `unpriced_counts`.
  Other failures include `no_live_candidates`, `token_counts` and `cost`.
  For cost differences, the preview sums the original active, billable blank requests directly with PostgreSQL `float8`.
  It compares each day, provider, account, client, app and model separately, without rounding or tolerance.
  If every disputed sum equals the daily value, the preview reports `cost_float_replay`. Otherwise it reports `cost`.
  PostgreSQL can change the addition order. Both results stay unmatched and neither identifies a project.
  Only `cost` and `cost_float_replay` rows include `costDifference`. Older gateways omit this field.
  For each day, provider, account, client, app and model, the preview subtracts the daily cost from the sum of raw request costs.
  `disputedKeys` counts combinations with a nonzero difference. The three USD amounts are decimal strings that preserve PostgreSQL numeric precision.
  `signedUsd` sums the differences. `absoluteUsd` sums their magnitudes so opposite differences cannot cancel. `maxAbsoluteUsd` gives the largest magnitude.
  These differences do not change reported spend or eligibility.
  Sum all rows for each provider and reason. Counts and costs describe the retained movement, including when live counters differ.
  For `same_session`, a successful labelled model request must agree with the prior project, provider, account, app, client and session.
  The check considers all active live dates. It separates `conflict`, `no_session` and `unconfirmed`. It never assigns projects.
- `PATCH /apps/:name/default-project` (gateway admin) and `PATCH /api/gateway/apps/:name/default-project` (console, needs `X-AIS-Console: 1`):
  body `{ "defaultProject": "org/repo" | null }`. It changes only `default_project`, also on a revoked app (the state stays `revoked`),
  and rewinds the project rollup for that app when the value changes. `404` when the app does not exist, `400` for a bad label.

### Daily project rollup (gateway admin API)

`GET /usage/projects/daily?from=&to=&provider=&identity=` on the gateway admin API (same bearer token as its siblings). It reads the daily
project rollup that the gateway pod keeps in the database (`gateway_usage_projects_daily`, migration 0036). The console reads it for
`GET /api/usage/projects`.

- `from`, `to`: inclusive `YYYY-MM-DD` days in the rollup zone (`AIS_USAGE_DAY_ZONE`). A bad day or `from` after `to` answers 400.
- `recent=1` uses the same 367-day limit as the session drilldown. The last day is today in the served rollup zone. Omit `from` and `to` when using this option.
- `provider` must be a known provider (400 otherwise). `identity` is 1 to 256 characters with no control character.
- `by=client` keeps the clients (user agent families) apart. The default groups all clients. `by=detail` groups clients and retains model, app and consumer. Other values return 400.
- 503 until the rollup has run once, with the body `{ "error": ..., "code": "rollup_not_run" }`; the console treats a 503 as "not run yet" only with that code. Rows are capped at 200,000: the NEWEST days are kept (`truncated`, `truncatedBefore`). The read has a 20 s statement limit.
- The answer carries `zone`, `rolledThrough`, `projectDataFrom` (first day with a reported project), `backfilled`, `updatedAt` and `estimate: true`.

```jsonc
{ "estimate": true, "zone": "UTC", "rolledThrough": "2026-12-04", "projectDataFrom": "2026-12-02", "backfilled": true, "updatedAt": "2026-12-03T05:00:00.000Z",
  "truncated": false, "truncatedBefore": null,
  "rows": [ { "day": "2026-12-02", "provider": "claude", "identity": "example", "client": "", "project": "acme/widget", "requests": 4,
              "inputTokens": 100, "outputTokens": 40, "cacheReadTokens": 0, "cacheWriteTokens": 0, "estCostUsd": 0.0006, "unpricedRequests": 0,
              "lastTs": "2026-12-02T10:00:00.000Z" } ] }
```

`project` is `org/repo` (2 to 3 segments, lower case) as the wrapper reported it in the request header `X-AIS-Project`, or `""` when the request reported none and no verified evidence resolves it.

### Project session spend

`GET /usage/projects/sessions` on the gateway admin API is also available at `GET /api/usage/projects/sessions` on the console.
The request needs `project`, `zone`, and inclusive `from` and `to` days, with a maximum span of 367 days.
Use an empty `project` for unattributed usage and the `zone` from the project report.
Optional `provider` and `identity` filters match the project report.
The default `offset` is zero. Use `nextOffset` for the next page of up to 50 account slices.

Each slice gives the provider, client, native session ID, account, request count, four token counts, estimated USD and unpriced request count.
The session total and account count cover the complete filtered window, even when some accounts are on another page.
An `app` identifies matching live gateway traffic for the account, provider, client and session.
A named project must agree, and a different app prevents the link even when its project is empty.
Without this evidence the session reference stays scoped to the account.
`projectVerified: false` marks a project inferred by the report that the import did not name.

The four `totals` entries cover the complete filtered window on every page.
`sessions`, `withoutSession` and `unverifiedProject` sum to the imported total. Adding `other` gives the current ledger total.
Each entry includes the same amount fields as a slice. A request without a price adds to the unpriced count when it carries tokens.
The console compares the current ledger total with the project rollup and displays any difference.
A 503 indicates that the read is unavailable or the served report uses a different time zone.

### Daily tool rollup (gateway admin API)

`GET /usage/tools/daily?from=&to=&app=&provider=&identity=` on the gateway admin API (same bearer token as its siblings). It reads
the daily tool rollup that the gateway pod keeps in the database (`gateway_usage_tools_daily`). The console reads it for
`GET /api/usage/breakdown/series`.

- `from`, `to`: inclusive `YYYY-MM-DD` days in the rollup zone. A bad day or `from` after `to` answers 400. No bound reads all days.
- `provider` must be a known provider (400 otherwise). `app` and `identity` are 1 to 256 characters with no control character.
- `by=app` keeps the apps apart. Without it apps are summed and each row has `app: ""`. Any other `by` is a 400.
- 503 until the rollup has run once. Rows are capped at 200,000: the NEWEST days are kept, `truncated` is true and `truncatedBefore` names the oldest kept day.
- The answer also carries `backfilled` (a full pass reached today for the served zone) and `updatedAt`. While a new day zone is built, the old complete zone is served.

`GET /usage/tools/revision` answers `{ zone, rolledThrough, toolDataFrom, backfilled, updatedAt }` from one row (same token, 503 before the first run).

```jsonc
{ "estimate": true, "zone": "UTC", "rolledThrough": "2026-12-03", "toolDataFrom": "2026-11-02", "backfilled": true, "updatedAt": "2026-12-02T10:00:00.000Z", "truncated": false, "truncatedBefore": null,
  "rows": [ { "day": "2026-12-02", "app": "web", "provider": "claude", "identity": "example", "model": "claude-sonnet-5",
              "kind": "tool", "name": "Bash", "requests": 4, "toolCalls": 4, "toolErrors": 0,
              "inputTokens": 0, "outputTokens": 40, "cacheReadTokens": 0, "cacheWriteTokens": 0, "estCostUsd": 0.0006 } ] }
```

`kind` is `conversation` (name empty), `tool`, `mcp`, `edit` or `web`. The ledger holds one row per request with the exact number of
tool calls and the DISTINCT tool names, not one entry per call. So the rule is applied as far as the ledger allows: prompt tokens stay on
`conversation`, and the output of a request with tool calls splits evenly over its distinct names. A call count per name is a lower
bound; the total of `toolCalls` over all rows is exact. `(unnamed)` holds calls with no stored name, and `(unattributed)` holds calls
beyond the distinct names plus the `tool_result` errors. `requests` counts a request once on `conversation` and once on each of
its names, so it does not add up across kinds. `estCostUsd` is an ESTIMATE: the group cost less the list-rate cost of the
output moved to tool rows. Days before `toolDataFrom` have no tool columns and count under `conversation` only.

### Session ingest (gateway admin API)

The shipper of `backup-client` sends the index rows of the session transcripts it stored as part objects. These routes
belong to the gateway admin API (admin port, `AIS_GATEWAY_ADMIN_URL`), not to the console. They are off unless
`AIS_GATEWAY_SESSIONS_INGEST=1` (or `true`). While they are off, every `/sessions/v1/*` path answers `404`.

Settings of the gateway:

- `AIS_GATEWAY_SESSIONS_INGEST`: `1` or `true` turns the routes on. Default off.
- `AIS_GATEWAY_SESSIONS_TOKEN`: the ingest token. Required when the routes are on. At least 32 characters. It must differ from the admin token.
- `AIS_GATEWAY_SESSIONS_FLUSH_GAP_SECONDS`: the least time between two flushes of one live file, 1 to 3600. Default 120. Every answer carries it as `flushGapSeconds`, so the shipper follows it.

Auth: `Authorization: Bearer <token>`. The ingest token opens `/sessions/v1/*` and no other admin route (every other route
answers `401` to it). The admin token opens these routes too. Wrong or missing token: `401`.

One session is stored once. A session is named by its tool (`kind`, for example `claude` or `codex`) and its session id
(`sessionRef`), not by the host path. The same session in two folders or on two nodes has one set of parts. The index
(`ais_session_path`) records every path that held it. Every request still names the path (`node`, `root`, `relPath`).

`GET /sessions/v1/ping` -> `{ ok, flushGapSeconds, limits: { cursors, files, parts, bodyBytes } }`. It reads the
database, so it proves the real client path. `503` with `Retry-After: 5` when the database is down.

`POST /sessions/v1/cursors` body `{ files: [{ kind, sessionRef, node, root, relPath }] }` (1 to 500 entries) ->
`{ flushGapSeconds, cursors: [null | { generation, committedBytes, committedLines, headSha256, held, anchor }] }` in the order asked.
`null`: the session is unknown. Start at byte 0 of generation 0. Otherwise continue at `committedBytes` of the newest
`generation`, even when another path stored the bytes. `held` says whether the asked path holds the CURRENT generation (a path that held only an older one is not a holder). `anchor` is `{ startOffset, endOffset, plainSha256 }` of the last stored part, or `null`.

`POST /sessions/v1/ingest` body `{ files: [record] }` (1 to 100 records). A record is
`{ kind, sessionRef, node, root, relPath, origin, pool?, parentRef?, generation, headSha256, anchor?, mtimeMs?, parts }`:

- `origin`: where the folder comes from (for example `t3-pool`, `agent-pod`, `host`). `pool`: the swap pool folder, when there is one.
- `headSha256`: SHA-256 of the first `min(4096, end of the last part)` bytes of the host file after this record.
- `anchor`: `{ startOffset, endOffset, plainSha256 }`, the SHA-256 of this path's own file bytes in the range of the last stored part (the range comes from the cursor answer). Required from a path that does not hold the current generation (`held: false`): the store compares it with the stored part that starts at `startOffset` and refuses the record when they differ. A holder may send it: a mismatch is then `rewritten`. The first writer of a new session sends none.
- `mtimeMs`: host modification time (ms since 1970, from 1970 to 2099). It moves `updatedAt` forward and gives the lag metric.
- `parts`: at most 64, in order and contiguous. A part is `{ startOffset, endOffset, lines, plainBytes, objectBytes, plainSha256, objectKey }`.
  Offsets are bytes of the plain file, cut at line ends. `plainBytes` equals `endOffset - startOffset` and is at most 64 MiB.
  `objectKey` is `objects/v1/<kind>/<16 hex of SHA-256 of sessionRef>/g<generation>/<name>` for the record's own session and generation (`<name>` is 1 to 128 of `A-Za-z0-9._-`, for example `0-4194304.gz.age`). The writer uploads the object first and sends the record second.
- `parts: []` records that this path holds a session that is stored already (a copy), with no new bytes.

The answer is `{ flushGapSeconds, results: [...] }`, one result per record, in order, with HTTP `200` whatever the results
are. A record is atomic and records do not depend on each other. A result is one of:

- `{ status: "committed", created, partsAdded, cursor }`: the new parts are stored and the cursor moved.
- `{ status: "duplicate", cursor }`: every part was stored already. Nothing changed. This is the answer to a retry after a lost answer.
- `{ status: "conflict", reason, cursor }`: refused. Nothing changed. `cursor` is where the session stands (`null`: unknown). Reasons:
  - `gap`: the first part starts after the cursor. Read again from `cursor.committedBytes`. For an unknown session the cursor is `null`: start at byte 0.
  - `overlap`: a part starts before the cursor and is not a repeat of the stored part (same end, same `plainSha256`).
  - `rewritten`: a path that holds the CURRENT generation has another head than the stored one, or an anchor that does not match (the file was rewritten). Send `generation + 1` from byte 0.
  - `generation_start`: a new generation must start at byte 0 and carry parts.
  - `stale_generation`: the generation is older than the stored one.
  - `other_copy`: the session is stored from another path, and this path does not hold the current generation and holds a different file under the same id (its head or anchor differs), or it asks for a new generation. Nothing is stored and the path is not recorded. Skip this copy. Only a holder of the current generation may start a new one, so two diverged copies never take turns.
  - `proof_required`: the path does not hold the current generation and sent no `anchor`. Nothing is stored and the path is not recorded. Read the cursor again and send the anchor.
  - `object_missing`: the gateway checked the part object in the object store and did not find it (only when the check is set up). Upload again.
- `{ status: "invalid", error }`: the record is malformed (a bug of the writer, not a race). Do not retry it unchanged. This covers a generation or `lines` above 2147483647, a `mtimeMs` outside 1970 to 2099, control characters (NUL included) in a text field, and an `objectKey` that is not under the session's prefix. The other records of the request go on.

A head shorter than 4 KiB grows with the file, so it cannot tell a rewrite or another copy. The head check applies once 4 KiB are stored. The anchor covers the bytes of the last stored part, whatever the size.

Errors of the whole request: `400` (body is not JSON, `files` is missing, empty or too long, a cursor entry is malformed),
`401`, `404` (feature off), `413` (body over 4 MiB), `503` with `Retry-After: 5` (database or object store check failed: back off and retry).

Metrics (gateway `/metrics`): `ais_sessions_ingest_requests_total{route,outcome}`, `ais_sessions_ingest_seconds`,
`ais_sessions_ingest_total{outcome}` (`committed`, `duplicate`, `conflict`, `invalid`, `object_missing`),
`ais_sessions_ingest_parts_total`, `ais_sessions_ingest_bytes_total{kind="plain|object"}`,
`ais_sessions_ingest_errors_total{kind}` (`store`, `auth`, `body`, `object_check`) and `ais_sessions_ingest_lag_seconds`
(host modification time to commit). No label holds a path, a session id or a token.

### Session restore (gateway admin API)

These two GET routes read a stored session back, so a pod can fetch a session file before a provider resumes it. They belong
to the gateway admin API, next to the ingest routes. They are off unless `AIS_GATEWAY_SESSIONS_RESTORE_TOKEN` is set. While it is unset,
every `/sessions/v1/restore*` path answers `404` to the admin token and `401` to any other caller.

Settings of the gateway:

- `AIS_GATEWAY_SESSIONS_RESTORE_TOKEN`: the restore token. At least 32 characters. It must differ from the admin token and the ingest token. The gateway refuses to start otherwise.
- `AIS_SESSIONS_S3_ENDPOINT`, `AIS_SESSIONS_S3_BUCKET`, `AIS_SESSIONS_S3_ACCESS_KEY_ID`, `AIS_SESSIONS_S3_SECRET_ACCESS_KEY`, `AIS_SESSIONS_AGE_IDENTITY` (and optional `AIS_SESSIONS_S3_PREFIX`, `AIS_SESSIONS_S3_REGION`): the same read-only object store key and age identity that the enrichment loop uses. When one is missing, the gateway logs a warning that names the variable and keeps the routes off (`404`).

Auth: `Authorization: Bearer <token>`. The restore token opens these two routes and nothing else (every other route answers `401` to it). The ingest token does not open them. The admin token opens them too. Wrong or missing token: `401`.

`GET /sessions/v1/restore?kind=<claude|codex>&ref=<sessionRef>` returns the manifest of the CURRENT generation:

```json
{
  "kind": "claude",
  "sessionRef": "<sessionRef>",
  "generation": 0,
  "totalBytes": 8388608,
  "totalLines": 1200,
  "headSha256": "<hex>",
  "updatedAt": "2026-11-28T10:00:00.000Z",
  "parts": [{ "startOffset": 0, "endOffset": 4194304, "plainBytes": 4194304, "plainSha256": "<hex>" }],
  "paths": [{ "node": "<node>", "root": "<root>", "relPath": "projects/<slug>/<id>.jsonl" }]
}
```

Parts are in byte order and contiguous from 0. `totalBytes` equals the `endOffset` of the last part. `paths` lists every path that held the
session, as the shipper recorded it. The client writes the file at one of these `relPath` values. A sub-agent session has the ref `<session>/<agentId>`. The manifest holds no object key.
Answers: `200`; `400` (`kind` is not `claude` or `codex`, or `ref` is missing or has control characters); `404` `{"error":"unknown_session"}`;
`502` `{"error":"index_inconsistent"}` (the stored parts have a gap or do not end at the committed size); `503` with `Retry-After: 5` (database down).

`GET /sessions/v1/restore/part?kind=&ref=&generation=<n>&start=<startOffset>` returns the plain bytes of the one part that starts at `start` in that generation
(`application/octet-stream`). The gateway reads the object, decrypts it with the age identity, unzips it, and checks the length and the SHA-256 against the
index BEFORE it sends any byte. The headers are `X-Plain-Sha256` (the checked hash) and `Content-Length`. A part is at most 64 MiB. The client should check the
hash again and write the file in manifest order.
Answers: `200`; `400` (a parameter is missing or not a whole number); `404` `{"error":"unknown_part"}`; `502` `{"error":"part_unavailable","reason":"store|decrypt|checksum"}`
(the object is missing or unreadable, cannot be decrypted, or fails the length or hash check; no content byte is sent); `503` with `Retry-After: 5` (database down).
Nothing is ever stored, deleted or rewritten by these routes.

Metrics (gateway `/metrics`): `ais_sessions_restore_requests_total{route="manifest|part",outcome="ok|unknown|auth|bad_request|error"}`, `ais_sessions_restore_seconds`,
`ais_sessions_restore_bytes_total` (plain bytes sent) and `ais_sessions_restore_errors_total{kind="store|decrypt|checksum"}`. No label holds a path, a session id or a token.

### Auth

`GET /api/auth`

Per identity/tool auth health. States: `ok` (logged in), `expiring`,
`expired` (expiry in the past), `missing` (no credential file at all),
`unknown` (credential present but freshness not verifiable), and `retired`
(identity retired: not probed, `kind: "none"`, no fixes). `expiresAt` is
an ISO timestamp read from the stored credential where its shape exposes one
(claude `.credentials.json`, codex `auth.json` JWTs, kimi OAuth expiry,
pi/opencode `auth.json`); an entry also carries `lastRefreshAt`/`refreshError`
from the daemon-side refresh scheduler.

```jsonc
{
  "entries": [
    {
      "toolName": "kimi",
      "identity": "work",
      "kind": "oauth",             // oauth | apikey | cookie | none
      "state": "ok",               // ok | expiring | expired | missing | unknown | retired
      "detail": "token expires in 3h (refresh happens on next live fetch)",
      "fixable": ["refresh", "login"],
      "expiresAt": "2026-09-10T12:00:00.000Z",
      "lastRefreshAt": "2026-09-10T02:00:00.000Z",
      "refreshError": null                         
    }
  ]
}
```

Actions (all POST, JSON bodies):

| Route | Body | Effect |
|---|---|---|
| `POST /api/auth/zai-key` | `{ tool: "zai", identity, apiKey }` | writes crush.json provider entry |
| `POST /api/auth/subq-key` | `{ identity, apiKey }` | gateway mode only: stores the SubQ key as an encrypted store row; write-only, never echoed (see "SubQ accounts") |
| `POST /api/auth/bedrock-key` | `{ identity, apiKey, region }` | gateway mode only (503 without the store): saves the AWS Bedrock API key and region of a bedrock identity as the store row `.ais/gateway-members/bedrock/<identity>/api-key.json` (kind `login`, compare-and-swap). The region must match `^[a-z]{2}-[a-z0-9-]+-\d$` (400 otherwise), because the gateway builds the upstream host from it. The key is write-only: the answer is `{ ok, fingerprint, region }` and never holds the key. A retired identity is a 409, an unknown one a 404 |
| `POST /api/auth/grokbuild-key` | `{ identity, apiKey, email?, apiKeyExpiresAtMs? }` | gateway mode only (503 without the store): saves a Grok Build (Cursor SDK) User API key as the store row `.ais/gateway-members/grokbuild/<identity>/api-key.json` (kind `login`, compare-and-swap). The key is write-only: the answer is `{ ok, fingerprint }` and never holds the key. A retired identity is a 409, an unknown one a 404 |
| `POST /api/auth/kimi-refresh` | `{ identity }` | refreshes OAuth token if expired (live fetch path) |
| `POST /api/auth/login` | `{ tool, identity, redirectToConsole? }` | starts a login; see below. `tool: "gemini"` starts the Google One AI (Antigravity) sign-in. Setting `redirectToConsole: true` on a loopback Console host uses `http://<host>:<port>/auth/callback` for Gemini so the browser returns automatically |
| `GET /auth/callback` | `?state=...&code=...` | outside `/api/*`; guarded by the `Host` check and constant-time OAuth `state` match against an active flow. Completes the matching Gemini or managed CLI flow, notifies the open Console dialog via `BroadcastChannel` and `postMessage`, strips query parameters and redirects to `/auth` |
| `GET /api/auth/flows` | – | all active/recent login flows (active first). A flow with no `endedAt` is active. A client that reloads reads this list to resume a flow |
| `GET /api/auth/flows/:id` | – | one flow's current status |
| `POST /api/auth/flows/:id/submit` | `{ code }` | inject a pasted code/URL (claude's paste path) |
| `POST /api/auth/flows/:id/cancel` | `{}` | kill the login process, mark `cancelled` |

#### Login flows

Only one flow runs for each tool and identity. A second `POST /api/auth/login` for the same pair answers 409
`{ "error": "a login flow for <tool>/<identity> is already running", "flowId": "<id>" }`. The `flowId` field names the
running flow (the Google One AI sign-in does the same). A client can then read `GET /api/auth/flows/:id`, show the sign-in
link and paste box, or cancel it with `POST /api/auth/flows/:id/cancel`. The Identities page does this after a reload: it
shows "Resume sign-in" on the card of the account.

`POST /api/auth/login` runs the real CLI's own login with piped stdio so it
works on a headless machine. Per tool:

- **claude** — `claude auth login` under a `script`-allocated pseudo-terminal
  (its Ink UI renders nothing without a TTY). The authorize URL is parsed
  from the output; the redirect page is remote (no localhost callback), so
  the user completes sign-in on any device and pastes the shown code (or the
  full redirect URL) back, which the daemon injects on the CLI's stdin.
- **kimi in gateway mode** uses HTTP device authorisation. The managed OAuth flow shows the verification URL and
  user code. The console polls Kimi until approval, denial, cancellation or expiry. It saves the approved login in the
  gateway store. Check `gateway.outcome` for storage errors. No CLI, local credential file or pasted code is needed.
- **codex / grok / local kimi** — device-code flows (`codex login --device-auth`,
  `grok login --device-auth`, `kimi login`) under plain pipes: the CLI
  prints the verification URL plus a one-time code (both surfaced here) and
  polls the provider itself, so no paste is needed.
- **pi / opencode** — no daemon-managed flow (pi has no login subcommand;
  opencode's prompts are not scriptable): the response is a terminal
  handoff instead.
- **zai** — no login flow by design: use the api-key action.
- **gemini** (Google One AI, Antigravity): run by the console itself, no CLI.
  `POST /api/auth/login {"tool":"gemini","identity":"<name>"}` answers
  `kind: "managed"` with a flow whose `toolName` is `"gemini"`, `mode` is
  `"oauth"` and `authUrl` is a PKCE (S256) Google URL. The browser lands on
  `http://localhost:51121/oauth-callback?...`, which cannot load. The user
  pastes that address (or the bare code) to
  `POST /api/auth/flows/:id/submit {"code": "..."}`. The submit call waits for
  the token exchange and `loadCodeAssist`, then answers the finished flow.
  A bad paste answers 400 (`state mismatch`, wrong address, missing code) and
  leaves the flow open. A code works once (a second paste answers 409). A flow
  ends after 15 minutes (`errorCode` `expired_flow`). Failed flows carry
  `errorCode`: `expired_code`, `no_refresh_token`, `tos_violation`,
  `precondition_failed`, `project_missing`, `exchange_failed`, `unreachable`,
  `store_failed`. Start answers 503 when the OAuth client is not configured
  (`AIS_GEMINI_OAUTH_CLIENT_ID` and `AIS_GEMINI_OAUTH_CLIENT_SECRET`), 404 for
  a name that is not in the Gemini account registry, and 409 for a retired account, a swap
  pool, or a flow that already runs for the identity. A completed flow sets
  `gateway.outcome` "adopted" (the store holds the login) or "error" (signed in
  but the store push failed; `note` says why). `GET /api/auth` adds one row per
  stored login with `toolName: "gemini"`, `kind: "oauth"` and `fixable: ["login"]`.
  `state` is `"ok"`, or `"expired"` with the reason in `detail` when Google
  rejected the saved login (`invalid_grant`), when the access token is past its
  expiry (the gateway keep-alive is not renewing it), or when Google blocked the
  account (403 TOS_VIOLATION or 412, shown as "blocked by Google" with the time,
  also when no login is stored). Retired identities and swap pools have no row.
  The rows come from the console host's copy of the member store: they are as
  current as the store sync that brings the gateway's renewals to that host.
  The response holds no token, code or client secret, only a 16 hex digit
  fingerprint of the refresh token.

Managed response (`kind: "managed"`):

```jsonc
{
  "kind": "managed",
  "flow": {
    "flowId": "uuid",
    "toolName": "claude",
    "identity": "work",
    "status": "waiting",   // starting | waiting | callback | completed | failed | cancelled
    "mode": "pty",         // pty | pipes
    "authUrl": "https://...",
    "deviceCode": "4L6A-6ISQH",  // device flows only; not a secret
    "instruction": "...",        // shown next to the paste box
    "acceptsPaste": true,
    "error": null,
    "startedAt": "...", "updatedAt": "...", "endedAt": null
  }
}
```

Terminal-handoff response (`kind: "terminal"`): `{ kind: "terminal",
spawned: bool, command }` — best-effort spawn into a detected terminal
emulator, or the command to run by hand on headless hosts. `callback`
status means the identity's credential file appeared or changed (path +
mtime + size fingerprint only, never contents) while the CLI is still
finishing. Flows time out after 15 minutes; error text is redacted
(token-shaped runs are stripped). Poll `/api/auth/flows/:id` about every
1.5s while a flow is active.

Credential renewal (`AuthRefreshScheduler`, daemon-side; OAuth grants):

`GET /api/auth/refresh` returns one status row per refreshable identity:

```jsonc
{
  "results": [
    {
      "tool": "codex",
      "identity": "personal",
      "lastAttemptAt": "2026-09-10T01:38:14.927Z",
      "lastSuccessAt": "2026-09-05T10:30:56.178Z",
      "lastError": "the login was revoked",
      "consecutiveFailures": 41,   // reset to 0 by any success; the UI escalates at >= 3
      "running": false
    }
  ]
}
```

| Route | Body | Effect |
|---|---|---|
| `POST /api/auth/refresh` | `{ tool, identity }` | runs that tool's refresher now and returns the updated row; failures never throw, they land in `lastError` |

### Voice room archives

Archived Voice chats keep a finished conversation out of the live agent context.
Every mutating route needs `X-AIS-Console: 1`. Every answer sends `Cache-Control: no-store`.
`:roomId` is the Voice room id (the page uses `default`). The console stores archives in
Postgres (`voice_room_archives`) or in the local rooms file (`archives` array).

- `POST /api/voice/rooms/<roomId>/archive` with optional `{ "title": string }`
  (1 to 160 characters, default `Archive chat`). It copies the turns, summary and roster
  into a new archive, then clears the active room. It answers
  `{ ok: true, archive: ArchiveMeta | null, room: Checkpoint }`. The `room` is empty.
  A room with no turns and no summary creates no archive (`archive: null`).
- `GET /api/voice/rooms/<roomId>/archives` answers `{ archives: ArchiveMeta[], backend }`,
  newest first, at most 100.
- `GET /api/voice/rooms/<roomId>/archives/<archiveId>` answers `{ archive }` with `roster`
  and `turns` added. A missing archive answers `404`.
- `PATCH /api/voice/rooms/<roomId>/archives/<archiveId>` with `{ "title": string }`
  renames the archive (trimmed, 1 to 160 characters). It answers `{ archive: ArchiveMeta }`.
  An empty or long title answers `400`. A missing archive answers `404`.
- `DELETE /api/voice/rooms/<roomId>/archives/<archiveId>` answers `{ ok: true, deleted }`.

`ArchiveMeta` is `{ id, roomId, title, summary, turnCount, createdAt, updatedAt }`.
The page shows archived turns read-only. It never sends them to a live agent.

### Files

Whitelisted editable roots:

- `~/.ais` (shared skills, hooks, AGENTS.md, STANDING-DEFAULTS.md, config)
- Each existing tool container dir (`~/.claude`, `~/.codex`, `~/.grok`,
  `~/.kimi-code`, `~/.zai`, Pi dir)
- Each registered identity's configDir (covers custom locations), retired
  identities included (labelled "(retired)")

Traversal guard: resolved realpath must stay inside a whitelisted root;
symlink escapes rejected; junk dirs (`node_modules`, `.git`, caches...) are
skipped in listings; text files up to 2 MB.

Path convention: `GET /api/files/roots` and `GET /api/files/tree` return
paths in `~`-display form (e.g. `~/.ais`), and clients send them back
verbatim. A leading `~` (bare or `~/...`) expands to the real home before
the containment check, so `~` paths that land outside the chosen root are
still rejected; `~name` is treated as a literal file name. Paths without
`~` are relative to the chosen root.

| Route | Notes |
|---|---|
| `GET /api/files/roots` | root list with existence + label |
| `GET /api/files/tree?root=&path=` | dir listing (files+dirs, sizes, mtimes) |
| `GET /api/files/file?root=&path=` | `{ path, content, size, mtime, binary }` |
| `PUT /api/files/file` | `{ root, path, content }` atomic write; previous bytes kept at `~/.ais/web/file-backups/<ts>-<name>` |
| `POST /api/files/backup` | runs the git-managed config backup now; returns commit summary |

### Pricing

`GET /api/pricing`

Returns the resolved token pricing reference table for every known provider and model.

The local console uses the last catalogue it read through `/api/models` or `/api/models/:id`.
In HA mode, all replicas use one versioned snapshot in the gateway store.
The replica that refreshes it fetches the full admin catalogue and reads usage in the configured zone.
The request has a ten-second deadline. The catalogue read has an eight-second limit.
If a snapshot exists, the replica serves it and refreshes it in the background when due.
An empty catalogue, failed provider entry or stage, or failed usage read keeps the previous snapshot.
Each HA response includes `catalogueRevision`, `usageRevision` and `snapshotAgeSeconds`.
A failed refresh or catalogue at least 60 seconds old also sets `stale: true`.
If the shared snapshot is unavailable, the route returns HTTP 503 with `{"error":"catalogue_unavailable"}` and `Retry-After: 5`.

It combines:
- the live LiteLLM price cache (`src/identities/model-price-source.ts`, `source: "litellm"`),
- built-in fallback tables (`CHAT_MODEL_PRICES`, `ZAI_MODEL_PRICES`, `OPENCODE_GO_MODEL_PRICES`, `AWS_BEDROCK_MODEL_PRICES`, `source: "fallback"`),
- built-in and normalised model aliases (`CHAT_MODEL_ALIASES`, `OPENCODE_GO_MODEL_ALIASES`, and live ids resolved through `normaliseChatModelId`, `source: "alias"` with `resolvedTo`),
- any models seen in recent live gateway usage or the last observed models catalogue that have no price (`source: "unpriced"`, with `null` rates).

```jsonc
{
  "fetchedAt": "2026-11-15T12:00:00.000Z", // ISO 8601 string, or null when not fetched
  "litellmUrl": "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
  "litellmCount": 120,
  "fallbackCount": 60,
  "aliasCount": 8,
  "unpricedCount": 1,
  "providers": ["anthropic", "openai", "gemini", "grok", "kimi", "zai", "opencode", "bedrock"],
  "usageAvailable": true, // false when no recent live usage was read; then every `used` is false
  "models": [
    {
      "model": "claude-opus-5",
      "provider": "anthropic",
      "inputPer1M": 5,
      "outputPer1M": 25,
      "cacheReadPer1M": 0.5,
      "cacheWritePer1M": 6.25,
      "source": "litellm",
      "used": true
    },
    {
      "model": "gemini-pro-orchestrator-neon",
      "provider": "gemini",
      "inputPer1M": 3,
      "outputPer1M": 15,
      "cacheReadPer1M": 0.15,
      "cacheWritePer1M": 3,
      "source": "alias",
      "resolvedTo": "gemini-4-neon",
      "used": false
    },
    {
      "model": "kimi-k9-unpriced",
      "provider": "kimi",
      "inputPer1M": null,
      "outputPer1M": null,
      "cacheReadPer1M": null,
      "cacheWritePer1M": null,
      "source": "unpriced",
      "used": false
    }
  ]
}
```

`used` is `true` when the provider and model pair is in recent live usage (the same usage read that adds unpriced models). Placeholder model ids (empty, `unknown`, `<synthetic>`, any id wholly in angle brackets) never appear as rows and never set `used`. `usageAvailable` is `false` when the usage read failed or held no real model. The web page then ignores its "Used models only" filter and shows every row with a short note.

The web page keeps the filter in the URL: absent means "Used models only" is on, `?used=0` means off.

### Placeholder model ids in usage

Usage reports (`/api/usage`, gateway usage) never list a placeholder model id (`src/shared/model-id.ts`). Tokens and cost on such a row stay in every total. They appear under the fixed model name `(no model reported)`, which the web model filters leave out. A placeholder row with no tokens and no cost is dropped.

### Out-of-band `agy` telemetry and quota ingest (Gateway Admin API)

Direct-OAuth `agy` instances report usage and quota snapshots out of band to the gateway admin listener. Both routes fail closed on missing or invalid bearer tokens. Callers authenticate with `Authorization: Bearer <token>` using either `AIS_GATEWAY_ADMIN_TOKEN` or the scoped `AIS_GATEWAY_AGY_TELEMETRY_TOKEN` (which grants access to these two `POST` routes only).

#### `POST /telemetry/agy/usage`

Records one event or a batch (`{ "events": [...] }`, at most 200 events, body cap 512 KiB) from `agy`'s `PostInvocation` hook (`transcript.jsonl`) or ACP turn events into `gateway_usage` with `provider = "gemini"`, real vendor list pricing (`model-pricing.ts`), project attribution (`project` or `X-AIS-Project`), and Prometheus request/token counters.

```jsonc
{
  "events": [
    {
      "identity": "user-a",
      "session_id": "conv-123",
      "invocation_id": "inv-001",        // or non-negative integer `step_index`
      "model": "gemini-4-neon",
      "requested_model": "gemini-4-neon", // optional; defaults to `model`
      "input_tokens": 1200,               // uncached input tokens (0..100000000)
      "output_tokens": 350,               // output tokens (0..100000000)
      "cache_read_tokens": 800,           // optional, default 0
      "cache_write_tokens": 0,            // optional, default 0
      "thought_tokens": 120,              // optional reasoning token subset
      "timestamp": "2026-12-23T12:00:00.000Z", // optional ISO-8601
      "project": "org/repo",              // optional; falls back to X-AIS-Project
      "app": "agy-direct",                // optional; default "agy-direct"
      "client": "agy-post-invocation",    // optional; default "agy-post-invocation"
      "status": "ok",                     // optional: "ok" | "error" | "aborted"
      "http_status": 200,                 // optional integer 0..599
      "latency_ms": 1450,                 // optional integer 0..86400000
      "streamed": true                    // optional boolean, default true
    }
  ]
}
```

Idempotency is enforced atomically per `(identity, session_id, invocation_id)` via `gateway_agy_telemetry_events` (`agy-oob:<sha256>`). Duplicate deliveries return HTTP 200 without double-counting usage rows or Prometheus metrics:

```json
{ "ok": true, "accepted": 1, "duplicates": 0 }
```

#### `POST /telemetry/agy/quota`

Records a low-frequency quota snapshot from `agy usage --json` into the shared Gemini `usage_readings` store, surfacing 5-hour and weekly windows in `GET /limits?provider=gemini`, `ais limits`, and `GET /t3/quota?provider=gemini` without inline gateway polling.

```jsonc
{
  "identity": "user-a",
  "observed_at": "2026-12-23T12:00:00.000Z", // optional ISO-8601
  "five_hour": {
    "utilization": 25,                        // or used_percent / remaining_percent / remaining_fraction
    "resets_at": "2026-12-23T17:00:00.000Z"   // optional ISO-8601
  },
  "seven_day": {                              // or `weekly`
    "utilization": 10,
    "resets_at": "2026-12-30T00:00:00.000Z"
  }
}
```

Also accepts `windows: [{ label: "five-hour" | "seven-day", utilization, resets_at?, model?: "Gemini" | "Third-party" }]`. Returns HTTP 200 with `{ ok: true, identity, observedAt, status, windows }`.

