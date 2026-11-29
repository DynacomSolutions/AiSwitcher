import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { importPiCredentials, planPiCredentialSync, syncPiCredentials, type JsonObject } from "../../src/identities/pi-auth.ts";

const roots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ais-pi-auth-test."));
  roots.push(root);
  return root;
}

async function json(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await Bun.write(path, JSON.stringify(value));
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("importPiCredentials", () => {
  test("merges all AIS provider credentials and OpenCode Go without discarding existing Pi auth", async () => {
    const root = await temporaryRoot();
    const pi = join(root, "pi");
    const claude = join(root, "claude");
    const codex = join(root, "codex");
    const grok = join(root, "grok");
    const kimi = join(root, "kimi");
    const zai = join(root, "zai");

    await json(join(pi, "auth.json"), { existing: { type: "api_key", key: "keep-me" } });
    await json(join(pi, "models.json"), { providers: { existing: { baseUrl: "http://localhost" } } });
    await json(join(claude, ".credentials.json"), {
      claudeAiOauth: { accessToken: "claude-access", refreshToken: "claude-refresh", expiresAt: 2_000_000_000_000 },
    });
    await json(join(codex, "auth.json"), {
      tokens: { access_token: "codex-access", refresh_token: "codex-refresh" },
    });
    await json(join(grok, "auth.json"), {
      account: { key: "grok-access", refresh_token: "grok-refresh", expires_at: 2_000_000_000 },
    });
    await json(join(kimi, "credentials", "kimi-code.json"), {
      access_token: "kimi-access", refresh_token: "kimi-refresh", expires_at: 2_000_000_000_000,
    });
    await json(join(zai, "crush.json"), { providers: { zai: { api_key: "zai-plan-key" } } });

    const result = await importPiCredentials(pi, {
      claude,
      codex,
      grok,
      kimi,
      zai,
      opencodeGoApiKey: "opencode-go-key",
    });
    expect(result.providers).toEqual([
      "anthropic",
      "openai-codex",
      "xai",
      "kimi-coding",
      "zai",
      "opencode-go",
    ]);

    const auth = await Bun.file(join(pi, "auth.json")).json();
    expect(auth.existing.key).toBe("keep-me");
    expect(auth.anthropic).toMatchObject({ type: "oauth", access: "claude-access", refresh: "claude-refresh" });
    expect(auth["openai-codex"]).toMatchObject({ type: "oauth", access: "codex-access" });
    expect(auth.xai).toMatchObject({ type: "oauth", access: "grok-access", expires: 2_000_000_000_000 });
    expect(auth["kimi-coding"]).toMatchObject({ type: "oauth", access: "kimi-access" });
    expect(auth.zai).toEqual({ type: "api_key", key: "zai-plan-key" });
    expect(auth["opencode-go"]).toEqual({ type: "api_key", key: "opencode-go-key" });

    const models = await Bun.file(join(pi, "models.json")).json();
    expect(models.providers.existing.baseUrl).toBe("http://localhost");
    expect((await stat(join(pi, "auth.json"))).mode & 0o777).toBe(0o600);
  });

  test("rejects an import with no selected credential sources", async () => {
    const root = await temporaryRoot();
    await expect(importPiCredentials(join(root, "pi"), {})).rejects.toThrow("No Pi credential sources");
  });
});

describe("planPiCredentialSync", () => {
  test("adds only missing providers and keeps existing ones untouched", () => {
    const current: JsonObject = {
      anthropic: { type: "oauth", access: "existing", refresh: "existing", expires: 1 },
    };
    const plan = planPiCredentialSync(current, {
      credentials: {
        anthropic: { type: "oauth", access: "newer", refresh: "newer", expires: 2 },
        zai: { type: "api_key", key: "zai-key" },
      },
    });
    expect(plan.added).toEqual(["zai"]);
    expect(plan.kept).toEqual(["anthropic"]);
    // The existing entry won: never clobbered by the (possibly staler) source.
    expect((current.anthropic as { access: string }).access).toBe("existing");
    expect((current.zai as { key: string }).key).toBe("zai-key");
  });
});

describe("syncPiCredentials", () => {
  async function zaiSource(root: string): Promise<string> {
    const dir = join(root, "zai");
    await json(join(dir, "crush.json"), { providers: { zai: { api_key: "zai-sync" } } });
    return dir;
  }

  test("writes only the missing providers and preserves every existing entry", async () => {
    const root = await temporaryRoot();
    const pi = join(root, "pi");
    await json(join(pi, "auth.json"), {
      anthropic: { type: "oauth", access: "keep", refresh: "keep", expires: 1 },
    });
    const result = await syncPiCredentials(pi, { zai: await zaiSource(root) });
    expect(result.added).toEqual(["zai"]);
    // kept only reports providers a SOURCE offered; the untouched anthropic
    // entry was never offered by a source here.
    expect(result.kept).toEqual([]);
    const auth = await Bun.file(join(pi, "auth.json")).json();
    expect(auth.anthropic).toEqual({ type: "oauth", access: "keep", refresh: "keep", expires: 1 });
    expect(auth.zai).toEqual({ type: "api_key", key: "zai-sync" });
    expect((await stat(join(pi, "auth.json"))).mode & 0o777).toBe(0o600);
  });

  test("a no-op sync leaves auth.json byte-identical", async () => {
    const root = await temporaryRoot();
    const pi = join(root, "pi");
    await json(join(pi, "auth.json"), { zai: { type: "api_key", key: "already" } });
    const before = await Bun.file(join(pi, "auth.json")).text();
    const result = await syncPiCredentials(pi, { zai: await zaiSource(root) });
    expect(result.added).toEqual([]);
    expect(await Bun.file(join(pi, "auth.json")).text()).toBe(before);
  });

  test("rejects a sync with no selected credential sources", async () => {
    const root = await temporaryRoot();
    await expect(syncPiCredentials(join(root, "pi"), {})).rejects.toThrow("No Pi credential sources");
  });
});
