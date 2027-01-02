# AIS MCP gateway (board row 28.556)

Status: design, approved by the owner on 14 Dec 2026. Model: Ergon `docs/design/mcp.md` (one mediated path, `tool_search` and
`tool_call`).

## Problem

- Agent pods give each provider its MCP servers one by one: `cloudwarden-secrets`, `donsetch` and `ais-browser` from the
  `.cluster` `agent-runtime` profile step, and `momento` and `t3-code` from the T3 session.
- Each client loads every tool schema eagerly. Antigravity exposes at most 64 MCP tools. Momento alone has 88, so
  `cloudwarden-secrets`, `donsetch`, `ais-browser` and 28 Momento tools never reach a Gemini session.
- Other clients have higher caps, so tool access is different for each provider. The owner rule: every gateway provider in
  T3 gets the same tools.
- The per-provider wiring is written six times (Claude and Kimi JSON, Codex TOML, OpenCode, Gemini, Crush). A new server
  must be added to every dialect.

## Decision

`ais mcp gateway` is one stdio MCP server in the `ais` binary. Every provider config holds this server only, in place of
the separate servers. It exposes a small, fixed tool list and routes calls to the upstream servers.

```
provider CLI --stdio--> ais mcp gateway --stdio--> donsetch, cloudwarden-secrets (pod commands)
                                        --HTTP---> ais-browser, momento (bearer token files)
```

### Tools the gateway exposes

| Tool | Input | Result |
|---|---|---|
| `tool_search` | `query` (text), optional `server`, optional `limit` (default 8, max 25) | Matching tools: full name `<server>__<tool>`, description, input schema |
| `tool_call` | `name` (`<server>__<tool>`), `arguments` (object) | The upstream result, unchanged except for the size bound |
| `tool_servers` | none | Each upstream: name, state (`ready`, `starting`, `failed` with reason), tool count |

- The fixed list stays at 3 tools, so no client cap can drop a server again.
- The `instructions` of the gateway tell the model to search first, then call by full name.
- Search ranks by exact name, then name words, then description words. It needs no network and no model.

### Upstreams

- One config file names the upstreams: `AIS_MCP_GATEWAY_CONFIG`, default `~/.ais/config/mcp-gateway.json`.
- An entry is `stdio` (`command`, `args`, `env` names to pass through) or `http` (`url`, `tokenFile`). A token is read from
  its file at connect time. A token never appears in the config, argv, logs or results.
- Connections start lazily on first search or call, in parallel, each with its own timeout. A failed upstream never blocks
  the others. `tool_servers` and `tool_search` surface `degraded: true`, `unavailableServers`, `configErrors`, and a `warning`
  naming which upstream failed and why (and `tool_search` returns `isError: true` when `server` explicitly targets a failed or
  unconfigured upstream).
- A failed connect, failed `listTools`, empty tool-list discovery blip, transport close, HTTP 5xx, expired HTTP session (404), or
  auth 401 detaches the cached client/tool list so the next search or call reconnects and recovers automatically within the same
  session. Detached clients drain in-flight sibling calls before closing locally without sending an HTTP session `DELETE` (which is
  reserved for gateway shutdown so `ais-browser` tabs stay open). Request timeouts and JSON-RPC errors from a live server keep the
  client open.
- When the `momento` upstream genuinely fails discovery, connect, or transport/HTTP 5xx calls, the gateway atomically writes/touches
  `AGENT_GUARD_MOMENTO_OUTAGE_STAMP` (default `<AGENT_GUARD_CACHE_DIR || <XDG_CACHE_HOME || ~/.cache>/agent-guard>/momento-outage.stamp`,
  mode `0600`) and removes it once `momento` recovers with a non-error response, so `agent-guard` can distinguish genuine Momento
  outages from model prose. Client/model-triggerable errors (HTTP 400/401/403/404/413/429, JSON-RPC errors from a live server,
  single-call timeouts), late failures from replaced clients, pool shutdown, and missing/invalid config entries do not write the stamp.
- The tool list of each upstream is cached for the session once non-empty. A `notifications/tools/list_changed` from an upstream
  clears its cache.
- The gateway uses the official `@modelcontextprotocol/sdk` client (exact pinned version) for both transports.

### Limits and safety

- A text result larger than 256 KiB is cut with a clear note. Images, audio, embedded resources, and `structuredContent` pass
  through inline inside that bound; when an `image`, `audio`, embedded `resource`, or `structuredContent` part exceeds 256 KiB,
  the gateway decodes and spills it atomically to a `0600` file under `AIS_MCP_GATEWAY_SPILL_DIR` (default
  `~/.ais/cache/mcp-gateway-spill`, `0700` owner-only real directory, never following symlinks) and returns a concise text notice
  with the absolute file path, MIME type, and byte size so agents can inspect full-resolution attachments via `read_file`.
- Each call has a timeout (default 120 s, per entry override) and ends with the client's cancel.
- Upstream errors return as MCP tool errors (`isError: true`) with the upstream text. The gateway never retries a call.
- `tool_call` separates unknown-tool (`[unknown_tool]`), argument validation (`[malformed_args]`), and upstream/transport
  (`[upstream_error]`) failures cleanly using only already-cached tool catalogues (never triggering live upstream connects
  or `listTools` on the error path, so health and Momento outage stamps remain invariant and hung upstreams cannot stall
  error replies):
  - Unknown tool names (missing `<server>__<tool>` separator, unknown server, `-32601`, or a tool absent from the upstream's
    cached catalogue) return up to 5 closest valid matching tool names ranked by prefix, token, and edit similarity (with
    requested names bounded to 256 characters for scoring and echo) alongside a hint. Tools already present in the cached
    catalogue are never classified as `[unknown_tool]`.
  - Argument validation failures (non-object `arguments`, upstream `-32602` excluding SDK output-schema/`structuredContent`
    validation errors which classify as `[upstream_error]` with no retry hint, or structured JSON codes / anchored prefixes
    for `missing_field` / `invalid_argument` / `invalid_params` on a known tool) attach the tool's bounded `inputSchema`
    (exact pretty or compact JSON up to 8 KiB, otherwise a summarized schema with `_truncated: true`) directly in the error
    response. On `isError` results, hints are appended as an extra text block so all original `content`, `structuredContent`,
    images, and spill behaviour stay intact.
- The gateway adds no permission layer of its own in this first version. Each provider CLI still asks its own approval for
  `tool_call`, as it does for any MCP tool. The upstream servers keep their own checks (Cloudwarden `secret_request`
  approval, ais-browser tab rules).
- For `momento__ask_user_question`, the gateway injects canonical T3 `thread_key` and `thread_link` (`t3-thread://v2/<envId>/<threadId>`)
  from `T3CODE_THREAD_ID` (falling back to `T3CODE_ROOT_THREAD_ID`) and `T3CODE_ENVIRONMENT_ID`, without hashing to `t3h:`.
  Missing, empty, non-string, or hex pod-slug `thread_key` values (`/^t3-(?:h-)?[0-9a-f]+$/i`) are replaced. A missing, null, or
  empty `thread_link` is always built from the canonical thread ID (never from the caller's `thread_key`), and explicit non-empty
  `thread_link` values are preserved. Both segments must pass an allowlist (`[A-Za-z0-9._:%-]+`, excluding `.` and `..`). Sessions
  that connect directly to Momento MCP without `ais mcp gateway` bypass this injection.
- One process per agent session, as for any stdio MCP server. No port, no listener, no new container.

## Scope

- In scope: every T3 gateway provider in agent pods: Antigravity and Gemini, Claude, Codex, OpenCode, Pi, Kimi, ZCode and
  Grok.
- Out of scope: the locked-down local models that may reach Higgsfield only. Their profiles keep their own fixed MCP list,
  and the gateway is never added to them.
- `t3-code` stays a separate server: T3 injects it per session, and it already uses search and call with 5 tools.
- `momento` moves behind the gateway in step 3, in agreement with the Momento orchestrator. Until then T3 keeps injecting it.

## Delivery

1. AiSwitcher: `ais mcp gateway` with tests (stdio and HTTP fake upstreams, search ranking, failure isolation, size bound,
   list change). Release through the normal `ais` release so `agent-runtime` bakes the binary.
2. `.cluster` `agent-runtime`: render `mcp-gateway.json` per pod from the current server list, and write only `ais-mcp` into
   each provider config (all six dialects). Keep the Higgsfield-only profiles unchanged. Prove on a canary pod per provider
   that `tool_servers` lists every upstream as `ready`.
3. Momento behind the gateway: add the pod's Momento binding as an `http` upstream and stop the T3 session injection.
4. Antigravity proof: a Gemini session runs `tool_search` and a `tool_call` on `cloudwarden-secrets`, `donsetch`,
  `ais-browser` and `momento`.

## Tests

- Unit: config parsing (bad entries are refused one by one), search ranking, name split, size bound, token redaction.
- Integration: a fake stdio server and a fake HTTP server, one of them failing. Search and call still work on the other.
- `.cluster`: golden render tests for each provider dialect, and a check that Higgsfield-only profiles hold no `ais-mcp`.
