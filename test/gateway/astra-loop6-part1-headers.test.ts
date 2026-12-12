import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyCrushProjectHeader, crushProjectHeaderConfig, openCodeProjectConfig } from "../../src/shared/project-headers.ts";
import { projectLabelForLaunch, projectLaunchAdditions } from "../../src/shared/project-label.ts";

// All data here is synthetic: invented owners, repositories and folders.

const GATEWAY = "http://127.0.0.1:47140/zai";
const isGateway = (url: unknown): boolean => typeof url === "string" && url.startsWith("http://127.0.0.1:47140");

describe("loop 6 fix E: the project header for zai (Crush) and opencode", () => {
  test("crush: the header goes on gateway providers only, replaces a stale one and keeps other headers", () => {
    const config = {
      providers: {
        zai: { type: "openai-compat", base_url: GATEWAY, api_key: "SYNTHETIC_FIXTURE_key", extra_headers: { "x-ais-project": "old-org/old-repo", "X-Other": "1" } },
        direct: { type: "openai-compat", base_url: "https://provider.example.invalid/v1", extra_headers: { "X-AIS-Project": "old-org/old-repo" } },
      },
      options: { disable_default_providers: true },
    };
    const out = crushProjectHeaderConfig(config, "acme-org/acme-app", isGateway);
    expect(out.changed).toBe(true);
    const providers = out.config.providers as Record<string, { extra_headers?: Record<string, string> }>;
    expect(providers.zai!.extra_headers).toEqual({ "X-Other": "1", "X-AIS-Project": "acme-org/acme-app" });
    // A provider that is not the gateway never carries the label, and a stale one is removed.
    expect(providers.direct!.extra_headers).toBeUndefined();
    expect(out.config.options).toEqual({ disable_default_providers: true });
    // No label: the header is removed everywhere; a second run changes nothing.
    const cleared = crushProjectHeaderConfig(out.config, undefined, isGateway);
    expect((cleared.config.providers as Record<string, { extra_headers?: Record<string, string> }>).zai!.extra_headers).toEqual({ "X-Other": "1" });
    expect(crushProjectHeaderConfig(cleared.config, undefined, isGateway).changed).toBe(false);
    expect(crushProjectHeaderConfig(out.config, "acme-org/acme-app", isGateway).changed).toBe(false);
  });

  test("crush: the launch writes crush.json atomically, keeps its mode and honours the pod override", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-loop6-crush-"));
    try {
      const path = join(dir, "crush.json");
      await writeFile(path, JSON.stringify({ providers: { zai: { base_url: GATEWAY, api_key: "SYNTHETIC_FIXTURE_key" } } }), { mode: 0o600 });
      const label = projectLabelForLaunch(dir, { AIS_PROJECT_LABEL: "Acme-Org/Acme-App" });
      expect(label).toBe("acme-org/acme-app");
      expect(await applyCrushProjectHeader(dir, label, isGateway)).toBe(true);
      const written = JSON.parse(await readFile(path, "utf8")) as { providers: { zai: { extra_headers: Record<string, string>; api_key: string } } };
      expect(written.providers.zai.extra_headers).toEqual({ "X-AIS-Project": "acme-org/acme-app" });
      expect(written.providers.zai.api_key).toBe("SYNTHETIC_FIXTURE_key");
      expect((await Bun.file(path).stat()).mode & 0o777).toBe(0o600);
      expect(await applyCrushProjectHeader(dir, label, isGateway)).toBe(false);
      // A missing file is left alone: the launch never fails for a label.
      await mkdir(join(dir, "empty"));
      expect(await applyCrushProjectHeader(join(dir, "empty"), label, isGateway)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("opencode: the inline config carries the header on gateway providers only, over the file's own headers", () => {
    const file = {
      provider: {
        gw: { options: { baseURL: GATEWAY, headers: { "X-Keep": "1" } } },
        direct: { options: { baseURL: "https://provider.example.invalid/v1" } },
      },
    };
    const out = openCodeProjectConfig(file, { instructions: ["/memory.md"] }, "acme-org/acme-app", isGateway);
    expect(out.changed).toBe(true);
    expect(out.config).toEqual({ instructions: ["/memory.md"], provider: { gw: { options: { headers: { "X-AIS-Project": "acme-org/acme-app" } } } } });
    // A stale label in an inherited inline config is removed from every provider.
    const stale = { provider: { direct: { options: { headers: { "X-AIS-Project": "old-org/old-repo" } } } } };
    expect(openCodeProjectConfig(file, stale, "acme-org/acme-app", isGateway).config).toEqual({
      provider: { direct: { options: {} }, gw: { options: { headers: { "X-AIS-Project": "acme-org/acme-app" } } } },
    });
    expect(openCodeProjectConfig(file, {}, undefined, isGateway).changed).toBe(false);
  });

  test("opencode: projectLaunchAdditions sets OPENCODE_CONFIG_CONTENT and keeps the caller's config", () => {
    const file = { provider: { gw: { options: { baseURL: GATEWAY } } } };
    const out = projectLaunchAdditions({
      tool: "opencode",
      label: "acme-org/acme-app",
      opencodeConfig: file,
      isGatewayUrl: isGateway,
      env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ["/memory.md"] }) },
    });
    expect(JSON.parse(out.env.OPENCODE_CONFIG_CONTENT!)).toEqual({ instructions: ["/memory.md"], provider: { gw: { options: { headers: { "X-AIS-Project": "acme-org/acme-app" } } } } });
    // An inherited value that is not JSON is never rewritten, and a launch without a gateway test adds nothing.
    expect(projectLaunchAdditions({ tool: "opencode", label: "acme-org/acme-app", opencodeConfig: file, isGatewayUrl: isGateway, env: { OPENCODE_CONFIG_CONTENT: "{not json" } }).env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(projectLaunchAdditions({ tool: "opencode", label: "acme-org/acme-app", opencodeConfig: file, env: {} }).env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    // Other tools never get an OpenCode config.
    expect(projectLaunchAdditions({ tool: "zai", label: "acme-org/acme-app", opencodeConfig: file, isGatewayUrl: isGateway, env: {} }).env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });
});
