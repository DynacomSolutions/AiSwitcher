import { expect, test } from "bun:test";
import { BROWSER_CLIENTS, KIMI_TOKEN_ENV, codexBlock, fileClients, relayBrowserEntry, type FileClient, type RenderInput } from "../../src/browser/clients.ts";
import { applyBlock, applyJsonEntry, hasForeignEntry, isOurJsonEntry } from "../../src/browser/entry-file.ts";
import { GATEWAY_PROVIDERS } from "../../src/gateway/types.ts";

const GW = "https://gw.example.test/gateway";
const input: RenderInput = { gateway: GW, ais: "/bin/ais", dir: "/h/x", tokenFile: "/run/ais-browser/token", tokenFileExplicit: true, token: "aisg_SYNTHETIC_FIXTURE_tok" };
const client = (id: string): FileClient => {
  const c = Object.values(BROWSER_CLIENTS).flat().find((x) => x.id === id);
  if (c?.kind !== "file") throw new Error(`no file client ${id}`);
  return c;
};

/** Gateway-only API-key / cluster-env providers: no wrapped CLI, so no browser-MCP client to configure. */
const NO_CLI_PROVIDERS: ReadonlySet<string> = new Set(["subq", "bedrock", "grokbuild", "localllm", "basalt"]);

test("every gateway provider has a client list, and every client has a kind", () => {
  for (const p of GATEWAY_PROVIDERS) {
    if (NO_CLI_PROVIDERS.has(p)) expect(BROWSER_CLIENTS[p]).toEqual([]);
    else expect(BROWSER_CLIENTS[p].length).toBeGreaterThan(0);
    for (const c of BROWSER_CLIENTS[p]) expect(c.provider).toBe(p);
  }
});

test("golden: Codex block, with and without the pod token file on the helper line", () => {
  const local = codexBlock(GW, "/bin/ais", "/h/x");
  expect(local).toBe(
    [
      "# >>> ais-browser (managed by ais browser codex-config) >>>",
      "[mcp_servers.ais-browser]",
      'url = "https://gw.example.test/gateway/browser/mcp"',
      `http_headers_helper = ${JSON.stringify("'/bin/ais' browser headers --tool=codex --config-dir='/h/x'")}`,
      "tool_timeout_sec = 135",
      "# <<< ais-browser <<<",
      "",
    ].join("\n"),
  );
  const pod = codexBlock(GW, "/bin/ais", "/h/x", "/run/ais-browser/token");
  expect(pod).toContain(`http_headers_helper = ${JSON.stringify("env AIS_BROWSER_AGENT_TOKEN_FILE='/run/ais-browser/token' '/bin/ais' browser headers --tool=codex --config-dir='/h/x'")}`);
  expect(pod).not.toMatch(/aisg_/);
});

test("golden: Grok reads the token from a file on every request", () => {
  const e = client("grok").render(input);
  expect(e).toEqual({
    format: "toml",
    block: ["# >>> ais-browser (managed by ais browser mcp-config, grok) >>>", "[mcp_servers.ais-browser]", 'url = "https://gw.example.test/gateway/browser/mcp"', 'bearer_token_file = "/run/ais-browser/token"', "# <<< ais-browser (grok) <<<", ""].join("\n"),
  });
  // Keys that empty T3's Grok limit panel are never written.
  expect(JSON.stringify(e)).not.toMatch(/grok_com_config|endpoints|\bauth\b/);
});

test("golden: OpenCode 2.x entry uses a {file:} header and no token text", () => {
  expect(client("opencode").render(input)).toEqual({ format: "json", path: ["mcp", "servers", "ais-browser"], value: { type: "remote", url: `${GW}/browser/mcp`, headers: { Authorization: "Bearer {file:/run/ais-browser/token}" } } });
});

test("golden: Kimi entry names an env var, never the token", () => {
  const e = client("kimi").render(input);
  expect(e).toEqual({ format: "json", path: ["mcpServers", "ais-browser"], value: { url: `${GW}/browser/mcp`, bearerTokenEnvVar: KIMI_TOKEN_ENV } });
  expect(JSON.stringify(e)).not.toContain("aisg_");
});

test("golden: Crush entry expands the token file at load", () => {
  expect(client("crush").render({ ...input, tokenFile: "/run/it's/token" })).toEqual({
    format: "json",
    path: ["mcp", "ais-browser"],
    value: { type: "http", url: `${GW}/browser/mcp`, headers: { Authorization: "Bearer $(cat '/run/it'\\''s/token')" } },
  });
});

test("golden: agy entry holds the token text (it has no file source) and two paths in a pod", () => {
  const c = client("agy");
  expect(c.needsToken).toBe(true);
  expect(c.render(input)).toEqual({ format: "json", path: ["mcpServers", "ais-browser"], value: { serverUrl: `${GW}/browser/mcp`, headers: { Authorization: "Bearer aisg_SYNTHETIC_FIXTURE_tok" }, disabled: false } });
  expect(c.targets("/f", "/h", false)).toEqual(["/f/config/mcp_config.json"]);
  expect(c.targets("/f", "/h", true)).toEqual(["/f/config/mcp_config.json", "/h/.gemini/config/mcp_config.json"]);
});

test("only agy renders token text: no other file client writes the token", () => {
  for (const c of Object.values(BROWSER_CLIENTS).flat()) {
    if (c.kind !== "file" || c.id === "agy") continue;
    expect(JSON.stringify(c.render(input))).not.toContain("aisg_SYNTHETIC_FIXTURE_tok");
  }
});

test("relay entry: ACP http server with the identity token, label and chat id", () => {
  const e = relayBrowserEntry({ gateway: `${GW}/`, token: "aisg_SYNTHETIC_FIXTURE_tok", label: "Fix the login", chatId: "thread-1" });
  expect(e).toEqual({
    type: "http",
    name: "ais-browser",
    url: `${GW}/browser/mcp`,
    headers: [
      { name: "Authorization", value: "Bearer aisg_SYNTHETIC_FIXTURE_tok" },
      { name: "X-AIS-Session-Label", value: "Fix%20the%20login" },
      { name: "X-AIS-Chat-Id", value: "thread-1" },
    ],
  });
});

test("file clients of Kimi and Z.ai exist (no provider is blocked)", () => {
  expect(fileClients("kimi").map((c) => c.id)).toEqual(["kimi"]);
  expect(fileClients("zai").map((c) => c.id)).toEqual(["crush"]);
  expect(BROWSER_CLIENTS.kimi.some((c) => c.kind === "relay")).toBe(true);
  expect(BROWSER_CLIENTS.zai.filter((c) => c.kind === "relay").flatMap((c) => (c.kind === "relay" ? c.agentIds : []))).toEqual(["zcode", "glm-acp-agent"]);
});

test("JSON entry: idempotent, keeps other keys, foreign entry untouched, remove prunes empty tables", () => {
  const path = ["mcp", "servers", "ais-browser"];
  const value = { type: "remote", url: `${GW}/browser/mcp`, headers: {} };
  const once = applyJsonEntry('{"theme":"dark"}', path, value);
  expect(once.foreign).toBe(false);
  expect(JSON.parse(once.text)).toEqual({ theme: "dark", mcp: { servers: { "ais-browser": value } } });
  expect(applyJsonEntry(once.text, path, value).text).toBe(once.text);
  const other = applyJsonEntry('{"mcp":{"servers":{"ais-browser":{"type":"remote","url":"https://other.example.test/x"}}}}', path, value);
  expect(other.foreign).toBe(true);
  const removed = applyJsonEntry(once.text, path, undefined);
  expect(JSON.parse(removed.text)).toEqual({ theme: "dark" });
  expect(() => applyJsonEntry("[1]", path, value)).toThrow();
  expect(() => applyJsonEntry("{ not json", path, value)).toThrow();
  expect(isOurJsonEntry({ serverUrl: `${GW}/browser/mcp` })).toBe(true);
  expect(isOurJsonEntry({ url: "https://other.example.test/mcp" })).toBe(false);
});

test("TOML blocks stay compatible with blocks of the old codex-config command", () => {
  const b = codexBlock(GW, "/bin/ais", "/h/x");
  expect(hasForeignEntry(applyBlock('model = "m"\n', b))).toBe(false);
});
