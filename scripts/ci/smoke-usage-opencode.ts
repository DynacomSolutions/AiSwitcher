import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type SchemaRef = { $ref?: string };
type UsageResponse = { location?: { directory?: string }; data?: unknown };
type UsageSchema = { properties?: { data?: { anyOf?: SchemaRef[] } } };
type OpenApi = {
  paths?: Record<string, { get?: { responses?: Record<string, {
    content?: { "application/json"?: { schema?: UsageSchema } };
  }> } }>;
  components?: {
    schemas?: {
      "UsageLimits.Info"?: { properties?: { google?: SchemaRef } };
      "UsageLimits.Google"?: { anyOf?: { properties?: Record<string, unknown> }[] };
    };
  };
};

const binary = resolve(Bun.argv[2] ?? "/opt/ais/usage-opencode/bin/opencode");
const profile = await mkdtemp(join(tmpdir(), "usage-opencode-"));
const password = "SYNTHETIC_FIXTURE_usage_smoke";

try {
  const workspace = join(profile, "workspace");
  await mkdir(workspace);
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: profile,
    XDG_CONFIG_HOME: join(profile, "config"),
    XDG_DATA_HOME: join(profile, "data"),
    XDG_STATE_HOME: join(profile, "state"),
    XDG_CACHE_HOME: join(profile, "cache"),
    TMPDIR: profile,
    OPENCODE_PASSWORD: password,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_FILEWATCHER: "1",
    OPENCODE_DISABLE_FFF: "1",
  };
  const version = Bun.spawnSync([binary, "--version"], {
    cwd: workspace, env, timeout: 10_000, killSignal: "SIGKILL",
  });
  assert.equal(version.exitCode, 0, version.stderr.toString() || "OpenCode version probe failed or exceeded 10 seconds");
  const release = version.stdout.toString().trim();
  assert.equal(release, "opencode v0.0.0-ais-usage.e6622724c0d94c13f4928ba7d2ae4c76ede4aa1e");

  const server = Bun.spawn([binary, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: workspace, env, stdin: "pipe", stdout: "pipe", stderr: "inherit",
  });
  const startupTimer = setTimeout(() => server.kill("SIGKILL"), 30_000);
  try {
    const output = server.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let ready = "";
    while (!ready.includes("\n")) {
      const { done, value } = await output.read();
      assert(!done, "OpenCode exited before reporting its server URL");
      ready += value;
    }
    clearTimeout(startupTimer);
    const origin = new URL(JSON.parse(ready.split("\n", 1)[0]!).url);
    assert.equal(origin.protocol, "http:");
    assert.equal(origin.hostname, "127.0.0.1");
    const headers = { Authorization: `Basic ${btoa(`opencode:${password}`)}` };
    const get = async <T>(url: URL): Promise<T> => {
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000), redirect: "error" });
      assert.equal(response.status, 200, url.pathname);
      return await response.json() as T;
    };
    const usage = new URL("/api/experimental/usage/limits", origin);
    usage.searchParams.set("location[directory]", workspace);
    const result = await get<UsageResponse>(usage);
    assert.equal(result.location?.directory, workspace);
    assert.equal(result.data, null);

    const spec = await get<OpenApi>(new URL("/openapi.json", origin));
    const success = spec.paths?.[usage.pathname]?.get?.responses?.["200"];
    const usageSchema = success?.content?.["application/json"]?.schema;
    assert(usageSchema?.properties?.data?.anyOf?.some((variant) => variant.$ref === "#/components/schemas/UsageLimits.Info"));
    const schemas = spec.components?.schemas;
    const google = schemas?.["UsageLimits.Info"]?.properties?.google;
    assert.equal(google?.$ref, "#/components/schemas/UsageLimits.Google");
    const available = schemas?.["UsageLimits.Google"]?.anyOf?.find((variant) => variant.properties?.usedPercent);
    assert(available?.properties?.remainingPercent && available.properties.models);
    console.log(`${release}: HTTP 200, empty usage, Google usage schema present`);
  } finally {
    clearTimeout(startupTimer);
    const shutdownTimer = setTimeout(() => server.kill("SIGKILL"), 5_000);
    try {
      server.stdin.end();
      await server.exited;
    } finally {
      clearTimeout(shutdownTimer);
    }
  }
} finally {
  await rm(profile, { recursive: true, force: true });
}
