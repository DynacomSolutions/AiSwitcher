import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditT3Instances } from "../../src/t3/instances/audit.ts";
import type { GatewayApp } from "../../src/t3/instances/plan.ts";
import { TOKEN_STAMP_FILE, tokenStamp } from "../../src/t3/instances/stamp.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const ROOT = "https://gw.example/gateway";
const CLAUDE_KEY = "aisg_SYNTHETIC_FIXTURE_claude";
const CODEX_KEY = "aisg_SYNTHETIC_FIXTURE_codex";
const CLAUDE: GatewayApp = { name: "agents-claude", provider: "claude", style: "anthropic", target: { kind: "pool" }, state: "active" };
const CODEX: GatewayApp = { name: "agents-codex", provider: "codex", style: "openai", target: { kind: "pool" }, state: "active" };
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

describe("T3 instance audit, redacted keys", () => {
  const ZAI: GatewayApp = { name: "agents-zai", provider: "zai", style: "anthropic", target: { kind: "pool" }, state: "active" };
  const KEY = "aisg_SYNTHETIC_FIXTURE_zai";
  const id = "t3-zai-pool-acp";
  const folder = () => join(home, ".t3", "gateway", id);
  const run = (extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) => auditT3Instances({ apps: [ZAI], gatewayRoot: ROOT, home, env: {}, secretsPath: store, ...extra });

  /**
   * An instance whose key entry T3 redacted, and no plaintext key is left in the folder. The sync makes no sensitive entry now (the
   * ZCode form keeps the key in the provider file), so the redacted entry and its hash file are made here, as an older form left them.
   */
  async function redacted(): Promise<void> {
    await writeFile(store, `AIS_GATEWAY_APP_AGENTS_ZAI_TOKEN=${KEY}\n`);
    // A pod run needs no zcode-acp on the host; the gateway list gives the entry its models.
    const fetchImpl = (async () => Response.json({ data: [{ id: "model-a" }] })) as unknown as typeof fetch;
    await syncT3Instances({ apps: [ZAI], home, env: {}, secretsPath: store, gatewayRoot: ROOT, flavour: "pod", binaryDir: "/opt/agents", fetch: fetchImpl });
    const s = JSON.parse(await readFile(settingsPath(), "utf8"));
    s.providerInstances[id].environment.push({ name: "Z_AI_API_KEY", value: "", sensitive: true, valueRedacted: true });
    await writeFile(settingsPath(), JSON.stringify(s));
    await rm(join(folder(), ".zcode"), { recursive: true, force: true });
    await writeFile(join(folder(), TOKEN_STAMP_FILE), `${tokenStamp(KEY)}\n`);
  }

  test("a redacted key is proved by the hash of the current token", async () => {
    await redacted();
    expect((await run())[0]).toMatchObject({ verdict: "pass", tokenSource: "gateway app agents-zai" });
  });
  test("a redacted key with no hash file is unverified, not a pass", async () => {
    await redacted();
    await rm(join(folder(), TOKEN_STAMP_FILE));
    const [row] = await run();
    expect(row!.verdict).toBe("unverified");
    expect(row!.tokenSource).toBe("none");
    expect(row!.reason).toContain("unverified");
  });
  test("a redacted key with no token to compare is unverified", async () => {
    await redacted();
    await writeFile(store, "");
    expect((await run())[0]!.verdict).toBe("unverified");
  });
  test("a redacted key whose hash is of another token fails", async () => {
    await redacted();
    await writeFile(store, "AIS_GATEWAY_APP_AGENTS_ZAI_TOKEN=aisg_SYNTHETIC_FIXTURE_rotated\n");
    const [row] = await run();
    expect(row!.verdict).toBe("fail");
    expect(row!.reason).toContain("does not match the current gateway token");
  });
});

describe("T3 instance audit, pod OpenCode", () => {
  const OPENCODE: GatewayApp = { name: "t3-opencode-pool", provider: "opencode", style: "openai", target: { kind: "pool" }, state: "active" };
  const KEY = "aisg_SYNTHETIC_FIXTURE_opencode";
  test("the base URL is read from the usage folder; without it the audit fails", async () => {
    const tokens = join(home, "tokens");
    await mkdir(tokens, { recursive: true });
    await writeFile(join(tokens, "t3-opencode-pool"), `${KEY}\n`, { mode: 0o600 });
    await syncT3Instances({ apps: [OPENCODE], home, env: {}, gatewayRoot: ROOT, flavour: "pod", binaryDir: "/opt/agents", tokenDir: tokens });
    const run = () => auditT3Instances({ apps: [OPENCODE], gatewayRoot: ROOT, home, env: {}, tokenDir: tokens });
    expect((await run())[0]).toMatchObject({ verdict: "pass", host: "gw.example", tokenSource: "gateway app t3-opencode-pool" });
    const usage = join(home, ".t3", "gateway", "t3-opencode-pool-usage");
    await rm(join(usage, "opencode.json"));
    expect((await run())[0]!.reason).toContain("no base URL found");
    await writeFile(join(usage, "opencode.json"), JSON.stringify({ provider: { gateway: { options: { baseURL: `${ROOT}/t3-opencode-pool/v1`, apiKey: "{file:token}" } } } }), { mode: 0o600 });
    expect((await run())[0]).toMatchObject({ verdict: "pass", host: "gw.example", tokenSource: "gateway app t3-opencode-pool" });
  });
  test("a usage-folder base URL on another host fails", async () => {
    const tokens = join(home, "tokens");
    await mkdir(tokens, { recursive: true });
    await writeFile(join(tokens, "t3-opencode-pool"), `${KEY}\n`, { mode: 0o600 });
    await syncT3Instances({ apps: [OPENCODE], home, env: {}, gatewayRoot: ROOT, flavour: "pod", binaryDir: "/opt/agents", tokenDir: tokens });
    const usage = join(home, ".t3", "gateway", "t3-opencode-pool-usage");
    await mkdir(usage, { recursive: true });
    await writeFile(join(usage, "opencode.json"), JSON.stringify({ provider: { gateway: { options: { baseURL: "https://vendor.example/v1" } } } }));
    const [row] = await auditT3Instances({ apps: [OPENCODE], gatewayRoot: ROOT, home, env: {}, tokenDir: tokens });
    expect(row!.verdict).toBe("fail");
    expect(row!.reason).toContain("vendor.example");
  });
});
