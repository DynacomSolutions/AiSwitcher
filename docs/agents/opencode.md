# OpenCode identity proxy

_Moved unchanged from the former monolithic AGENTS.md (original line numbers: 3343-3362). Read before touching this area._

### OpenCode identity proxy (2026-08-27)

- `opencode` is a real eighth AIS-managed CLI, separate from the retired
  zai-via-OpenCode experiment above. `OPENCODE_CONFIG` points
  `OPENCODE_CONFIG_DIR` at the identity root and redirects `XDG_DATA_HOME`,
  `XDG_CACHE_HOME`, and `XDG_STATE_HOME` into `data`, `cache`, and `state`
  subdirectories. OpenCode adds its own `opencode/` suffix to the XDG roots.
- `run`, `acp`, and `serve` are non-interactive entrypoints. The wrapper must
  never prompt for an identity in those modes. `serve` remains loopback-only
  unless the caller explicitly supplies another hostname.
- Provider credentials remain OpenCode-owned. In particular, never reuse
  Claude Pro/Max OAuth: Anthropic supports third-party clients with an API
  key. OpenAI/xAI use OpenCode's OAuth flows; Kimi For Coding and Z.AI Coding
  Plan use their dedicated product credentials.
- OpenCode identities mirror the same account boundaries used by the other
  AIS wrappers. Never aggregate credentials from unrelated AIS identities
  into one catch-all OpenCode profile.
- OpenCode currently participates in identity management, backup, update,
  upgrade, and SSH profile sync. Usage, limits, doctor, and resume degrade to
  their existing honest unsupported result until native collectors are added.

### Sessions through the T3 gateway

- OpenCode v2.4.5 sends its conversation ID in `x-opencode-session-id` on model turn requests.
- The gateway uses this ID for the request ledger and pool affinity. It sends the same ID to OpenCode Go in `x-opencode-session`.
- OpenCode can share its cache affinity ID across conversations. The gateway gives the conversation header priority over the cache affinity headers.
- T3 instance sync removes the old fixed `x-opencode-session` from managed gateway provider settings. It keeps other provider headers.
- Clients that send only `x-opencode-session` can continue to use it as their session ID.

### Web search through DonSeTch (mo-kfir16, owner decision 20 Dec 2026)

- OpenCode 2.x has a built-in `websearch` tool. With no provider chosen it shows a form (Exa, Firecrawl, Parallel, Tavily, TinyFish).
  The owner wants the cluster search instead: DonSeTch, the engine behind `donsetch__web_search` of the AIS MCP gateway.
- `src/t3/instances/opencode-websearch-plugin.js` is the one source file. It registers the provider `ais-donsetch` through
  `context.websearch.transform` and sets it as the plugin default. The plugin default wins over the stored `websearch:provider` key, so
  OpenCode never shows the form. The file is plain JavaScript because OpenCode loads it as is.
- `src/t3/instances/opencode-websearch.ts` embeds the file as text. Every T3 instance sync (`applyOne` in `sync.ts`) writes it to
  `<instance folder>/plugins/ais-websearch.js` for the kinds `opencode`, `opencode-gemini`, `opencode-subq`, `opencode-localllm` and
  `opencode-basalt`. That covers hosts only. Cluster agent pods do NOT run OpenCode from the T3 sync folder: agent-runtime renders an
  identity folder (`OPENCODE_CONFIG_DIR=<home>/.opencode/identities/<identity>`, for example identity `google-ultra`) and starts
  `agent-shim opencode-acp`, which is `agent-runtime/bin/acp-relay` and then `ais __acp_relay opencode`. So the relay installs the
  plugin too: `runAcpRelayProcess` (`src/cli/gateway/t3-acp.ts`) calls `installOpencodeWebsearchPluginForRelay` for agent `opencode`.
  It writes `<OPENCODE_CONFIG_DIR, else XDG_CONFIG_HOME/opencode, else ~/.config/opencode>/plugins/ais-websearch.js` with the same writer
  (`installOpencodeWebsearchPlugin`) when the file is missing or different. A failed install is logged to stderr and never stops the
  agent. AiSwitcher owns the file; a pod with a current `ais` needs no copy from `.cluster`. The earlier foreground-only plugin of
  `.cluster` is not changed.
- Call path: the plugin runs `donsetch search --json` with the command from the `donsetch` entry of the gateway config
  (`AIS_MCP_GATEWAY_CONFIG`, else `~/.ais/config/mcp-gateway.json`). Without an entry it uses the name `donsetch` on `PATH`. It
  does not start `ais mcp gateway`. Reasons: the CLI and the `donsetch mcp` server run the same search engine and return the same
  sources (measured: both gave `searxng`), the CLI gives full URLs and snippets where the MCP text gives handles, and no long-lived
  child is needed. Measured on hq0: CLI about 300 ms per search (first call 720 ms), a warm MCP server about 215 ms, a cold MCP start about 250 ms.
  The CLI inherits the whole environment, so it sees every variable the gateway passes through (`DONSETCH_*`).
- Honesty: a failed envelope or a missing binary rejects with the reason, and the reason goes to stderr (OpenCode shows the model only
  "Unable to search the web"). A degraded search keeps its results and marks the first one. An empty answer stays empty.
- The plugin is only loaded when OpenCode starts. OpenCode lists the provider a few seconds after start. Tests:
  `test/t3/opencode-websearch.test.ts`. Real-CLI proof: OpenCode 2.6.0 with the plugin shows `ais-donsetch` in
  `/api/websearch/provider` and a `websearch` call returns DonSeTch results with no form.
- Open: `webfetch` stays the built-in tool. It could use a plugin tool override to call `donsetch fetch`; that is a separate change.
