import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { checkIdentityTree, identityTreeCheckExitCode } from "../../src/gateway/identity-tree-check.ts";
import { makeRoot, writeRel } from "./transcript-kit.ts";

describe.skipIf(process.platform !== "linux")("identity tree check", () => {
  let root: string;
  const claude = (identity: string) => `claude/${identity}/.credentials.json`;
  const codex = (identity: string) => `codex/${identity}/auth.json`;
  const write = (path: string, value: unknown) => writeRel(root, path, JSON.stringify(value));
  const gateway = "aisg_SYNTHETIC_FIXTURE_gateway";
  const refresh = "SYNTHETIC_FIXTURE_refresh";

  beforeEach(async () => { root = await makeRoot(); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  test("classifies the Claude and Codex login files", async () => {
    await write(claude("null"), { claudeAiOauth: { accessToken: gateway, refreshToken: null } });
    await write(claude("absent"), { claudeAiOauth: { accessToken: gateway } });
    await write(claude("vendor"), { claudeAiOauth: { accessToken: gateway, refreshToken: refresh } });
    await write(claude("no-oauth"), { claudeAiOauth: [] });
    await write(claude("unknown"), { claudeAiOauth: { refreshToken: "" } });
    await write(codex("placeholder"), { tokens: { refresh_token: "none" } });
    await write(codex("vendor"), { tokens: { refresh_token: refresh } });
    await write(codex("empty"), { tokens: { refresh_token: "" } });
    await write(codex("missing"), {});
    await write("pi/other/auth.json", { tokens: { refresh_token: refresh } });

    const findings = await checkIdentityTree(root);
    expect(findings.map((row) => `${row.tool}/${row.identity} ${row.class}`).sort()).toEqual([
      "claude/absent gateway-entry", "claude/no-oauth no-oauth", "claude/null gateway-entry", "claude/unknown unknown-oauth",
      "claude/vendor vendor-refresh", "codex/empty empty", "codex/missing empty", "codex/placeholder placeholder", "codex/vendor vendor-refresh",
    ]);
    expect(identityTreeCheckExitCode(findings)).toBe(1);
  });

  test("reports a top-level MCP key and inspects only the names of variants", async () => {
    await write(claude("base"), { mcpOAuth: null });
    const variants = [".credentials.json.bak", ".credentials.json.pre-heal.123", ".credentials.json.tmp-123", "..credentials.json.ais-123.tmp"];
    for (const name of variants) {
      await write(`claude/base/${name}`, { claudeAiOauth: { refreshToken: refresh } });
    }
    const findings = await checkIdentityTree(root);
    expect(findings.filter((row) => row.class === "credential-variant").map((row) => row.file).sort()).toEqual(variants.sort());
    expect(findings.find((row) => row.class === "vendor-refresh")).toBeUndefined();
    expect(findings.find((row) => row.class === "mcp-oauth-present")).toEqual({ tool: "claude", identity: "base", class: "mcp-oauth-present" });
    expect(identityTreeCheckExitCode(findings)).toBe(1);
    expect(identityTreeCheckExitCode(findings.filter((row) => row.class !== "mcp-oauth-present"))).toBe(0);
  });

  test("skips linked directories and flags login and variant symlinks", async () => {
    await write("foreign/auth.json", { tokens: { refresh_token: refresh } });
    await mkdir(join(root, "codex", "base"), { recursive: true });
    await symlink(join(root, "foreign"), join(root, "codex", "linked"));
    await symlink(join(root, "foreign"), join(root, "claude"));
    await symlink(join(root, "foreign", "auth.json"), join(root, codex("base")));
    await symlink(join(root, "missing"), join(root, `${codex("base")}.bak`));
    await symlink(join(root, "codex"), join(root, "linked-root"));

    const findings = await checkIdentityTree(root);
    expect(findings).toEqual([
      { tool: "codex", identity: "base", class: "credential-file-symlink" },
      { tool: "codex", identity: "base", class: "credential-file-symlink", file: "auth.json.bak" },
    ]);
    expect(identityTreeCheckExitCode(findings)).toBe(1);
    await expect(checkIdentityTree(join(root, "linked-root"))).rejects.toThrow();
    await expect(checkIdentityTree(join(root, "linked-root", "base"))).rejects.toThrow();
  });

  test("reads at most 1 MiB and does not expose invalid JSON", async () => {
    const body = JSON.stringify({ claudeAiOauth: { accessToken: gateway } });
    const limit = 1024 * 1024;
    await writeRel(root, claude("exact"), body.padEnd(limit));
    await writeRel(root, claude("over"), body.padEnd(limit + 1));
    await writeRel(root, claude("corrupt"), "SYNTHETIC_FIXTURE_malformed");
    const findings = await checkIdentityTree(root);
    expect(findings.map((row) => `${row.identity} ${row.class}`).sort()).toEqual([
      "corrupt unreadable", "exact gateway-entry", "over unreadable",
    ]);
  });

  test("CLI supports both root sources and prints only findings", async () => {
    const home = join(root, "audit-home");
    await mkdir(home);
    await write(claude("base"), { claudeAiOauth: { accessToken: gateway, refreshToken: refresh } });
    await write(`alternate/${codex("base")}`, { tokens: { refresh_token: "none" } });
    const argv = [process.execPath, join(import.meta.dir, "../../src/ais.ts"), "gateway", "identity-tree-check"];
    const env = { ...process.env, HOME: home, AIS_TRANSCRIPT_ROOT: root };
    const json = Bun.spawnSync([...argv, "--json"], { env });
    expect(json.exitCode).toBe(1);
    expect(json.stderr.toString()).toBe("");
    expect(JSON.parse(json.stdout.toString())).toEqual([{ tool: "claude", identity: "base", class: "vendor-refresh" }]);

    const text = Bun.spawnSync([...argv, "--root", join(root, "alternate")], { env });
    expect(text.exitCode).toBe(0);
    expect(text.stdout.toString()).toBe('codex "base" placeholder\n');
    expect(text.stderr.toString()).toBe("");
    expect(await readdir(home)).not.toContain(".ais");
  });
});
