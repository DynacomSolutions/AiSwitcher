import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditT3Instances } from "../../src/t3/instances/audit.ts";
import type { GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const ROOT = "https://gw.example/gateway";
const CLAUDE_KEY = "aisg_SYNTHETIC_FIXTURE_claude";
const CODEX_KEY = "aisg_SYNTHETIC_FIXTURE_codex";
const CLAUDE: GatewayApp = { name: "agents-claude", provider: "claude", target: { kind: "pool" }, state: "active" };
const CODEX: GatewayApp = { name: "agents-codex", provider: "codex", target: { kind: "pool" }, state: "active" };
const CLAUDE_ID = ["claude", "pool"].join("-");
let home: string;
let store: string;

const settingsPath = () => join(home, ".t3", "userdata", "settings.json");
const sync = (apps: GatewayApp[]) => syncT3Instances({ apps, home, env: {}, secretsPath: store, gatewayRoot: ROOT });
const audit = (apps: GatewayApp[]) => auditT3Instances({ apps, gatewayRoot: ROOT, home, env: {} });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-audit-"));
  store = join(home, "keys");
  await writeFile(store, `AIS_GATEWAY_APP_AGENTS_CLAUDE_TOKEN=${CLAUDE_KEY}\nAIS_GATEWAY_APP_AGENTS_CODEX_TOKEN=${CODEX_KEY}\n`);
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(settingsPath(), "{}\n", { mode: 0o600 });
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("T3 instance audit, claude", () => {
  const folder = () => join(home, ".t3", "gateway", CLAUDE_ID);

  test("a claude instance written exactly as the sync writes it passes", async () => {
    await sync([CLAUDE]);
    const [row] = await audit([CLAUDE]);
    expect(row).toMatchObject({ id: CLAUDE_ID, verdict: "pass", host: "gw.example", tokenSource: "gateway app agents-claude" });
    expect(row!.fingerprint).toHaveLength(6);
  });

  test("the token is read from .credentials.json when the folder has no token file", async () => {
    await sync([CLAUDE]);
    await rm(join(folder(), "token"));
    const creds = JSON.parse(await readFile(join(folder(), ".credentials.json"), "utf8"));
    expect(creds.claudeAiOauth.accessToken).toBe(CLAUDE_KEY);
    expect((await audit([CLAUDE]))[0]).toMatchObject({ verdict: "pass", tokenSource: "gateway app agents-claude" });
  });

  test("a claude instance with no gateway token anywhere fails", async () => {
    await sync([CLAUDE]);
    await rm(join(folder(), "token"));
    await rm(join(folder(), ".credentials.json"));
    const [row] = await audit([CLAUDE]);
    expect(row).toMatchObject({ verdict: "fail", tokenSource: "none" });
    expect(row!.reason).toContain("no gateway token");
  });

  test("an unrelated MCP base_url and *_API_KEY in the copied settings.json do not fail", async () => {
    await sync([CLAUDE]);
    const path = join(folder(), "settings.json");
    const s = JSON.parse(await readFile(path, "utf8"));
    s.env = { ...s.env, FOO_API_KEY: "SYNTHETIC_FIXTURE_unrelated" };
    s.mcpServers = { docs: { type: "http", base_url: "https://mcp.example/api", env: { DOCS_API_KEY: "SYNTHETIC_FIXTURE_mcp" } } };
    await writeFile(path, JSON.stringify(s), { mode: 0o600 });
    expect((await audit([CLAUDE]))[0]).toMatchObject({ verdict: "pass", host: "gw.example" });
  });

  test("a real direct base URL still fails", async () => {
    await sync([CLAUDE]);
    const path = join(folder(), "settings.json");
    const s = JSON.parse(await readFile(path, "utf8"));
    s.env.ANTHROPIC_BASE_URL = "https://vendor.example/v1";
    await writeFile(path, JSON.stringify(s), { mode: 0o600 });
    const [row] = await audit([CLAUDE]);
    expect(row!.verdict).toBe("fail");
    expect(row!.reason).toContain("not the gateway host (vendor.example)");
  });

  test("a vendor ANTHROPIC_API_KEY in settings.json fails", async () => {
    await sync([CLAUDE]);
    const path = join(folder(), "settings.json");
    const s = JSON.parse(await readFile(path, "utf8"));
    s.env.ANTHROPIC_API_KEY = "SYNTHETIC_FIXTURE_vendor";
    await writeFile(path, JSON.stringify(s), { mode: 0o600 });
    expect((await audit([CLAUDE]))[0]!.reason).toContain("a key without the gateway prefix");
  });
});

describe("T3 instance audit, codex", () => {
  test("a codex pool whose home is an identity folder passes, whatever else the identity config holds", async () => {
    const identity = join(home, "identities", "synthetic");
    await mkdir(identity, { recursive: true });
    await writeFile(
      join(identity, "config.toml"),
      `model_provider = "ais-gateway"\n\n[model_providers.ais-gateway]\nname = "AIS Gateway"\nbase_url = "${ROOT}/agents-codex"\nwire_api = "responses"\n\n[mcp_servers.docs]\nbase_url = "https://mcp.example/api"\n\n[mcp_servers.docs.env]\nDOCS_API_KEY = "SYNTHETIC_FIXTURE_mcp"\n`,
      { mode: 0o600 },
    );
    await writeFile(settingsPath(), JSON.stringify({ providerInstances: { "codex-pool": { driver: "codex", enabled: true, config: { binaryPath: "/opt/agents/codex", homePath: identity } } } }), { mode: 0o600 });
    await sync([CODEX]);
    // The folder under the gateway dir is not used: the home is the identity folder.
    await rm(join(home, ".t3", "gateway", "codex-pool"), { recursive: true, force: true });
    const [row] = await audit([CODEX]);
    expect(row).toMatchObject({ id: "codex-pool", verdict: "pass", host: "gw.example", tokenSource: "gateway app agents-codex" });
  });

  test("a codex provider base_url on another host fails", async () => {
    await sync([CODEX]);
    const path = join(home, ".t3", "gateway", "codex-pool", "config.toml");
    const text = await readFile(path, "utf8");
    await writeFile(path, text.replace(/base_url = "[^"]*"/, 'base_url = "https://vendor.example/v1"'), { mode: 0o600 });
    const [row] = await audit([CODEX]);
    expect(row!.verdict).toBe("fail");
    expect(row!.reason).toContain("vendor.example");
  });
});
