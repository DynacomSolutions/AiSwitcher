import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEMINI_QUOTA_MARKER, GEMINI_QUOTA_SOURCE_ID, geminiQuotaUrl, planQuotaSource, quotaKeyHash } from "../../src/t3/instances/quota-source.ts";
import type { GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

// The T3 Limits tab for Gemini: one `http` usage limit source in settings.json that reads the gateway's /t3/quota.
const APP_KEY = "aisg_SYNTHETIC_FIXTURE_quota_source";
const SCOPE_KEY = "SYNTHETIC_FIXTURE_scope_key_0001";
const ADMIN_URL = "https://gw-admin.example";
const ROOT = "https://gw.example/gateway";
const POOL: GatewayApp = { name: "agents-gemini", provider: "gemini", style: "anthropic", target: { kind: "pool" }, state: "active" };
const CLAUDE: GatewayApp = { name: "agents-claude", provider: "claude", style: "anthropic", target: { kind: "pool" }, state: "active" };
const SOURCE = { adminUrl: ADMIN_URL, key: SCOPE_KEY };

let home: string;
let settingsPath: string;
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ flavour: "pod", apps, home, secretsPath: join(home, "keys"), gatewayRoot: ROOT, env: { AIS_GATEWAY_AGY_PASSTHROUGH: "0" }, quotaSource: SOURCE, ...extra });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t3-gemini-quota-"));
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(settingsPath, "{}\n", { mode: 0o600 });
  await writeFile(join(home, "keys"), `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_AGENTS_CLAUDE_TOKEN=${APP_KEY}\n`);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("planQuotaSource", () => {
  test("a missing source is made as an http source with the scoped key and the quota url", () => {
    const plan = planQuotaSource({}, SOURCE, undefined);
    expect(plan.change).toBe(true);
    expect(plan.next?.[GEMINI_QUOTA_SOURCE_ID]).toEqual({ kind: "http", label: "Gemini (AIS gateway)", url: `${ADMIN_URL}/t3/quota?provider=gemini`, managementKey: SCOPE_KEY, enabled: true });
    expect(plan.detail).not.toContain(SCOPE_KEY);
  });

  test("the same source is current, and so is one whose key T3 blanked after the marker recorded it", () => {
    const entry = { kind: "http", label: "Mine", url: geminiQuotaUrl(ADMIN_URL), managementKey: SCOPE_KEY, enabled: true };
    expect(planQuotaSource({ usageLimitSources: { [GEMINI_QUOTA_SOURCE_ID]: entry } }, SOURCE, undefined).change).toBe(false);
    const blanked = { ...entry, managementKey: "" };
    expect(planQuotaSource({ usageLimitSources: { [GEMINI_QUOTA_SOURCE_ID]: blanked } }, SOURCE, quotaKeyHash(SCOPE_KEY)).change).toBe(false);
    // Without the marker a blank key is a repair, and so is a key that changed.
    expect(planQuotaSource({ usageLimitSources: { [GEMINI_QUOTA_SOURCE_ID]: blanked } }, SOURCE, undefined).detail).toBe("key");
    expect(planQuotaSource({ usageLimitSources: { [GEMINI_QUOTA_SOURCE_ID]: blanked } }, { ...SOURCE, key: "SYNTHETIC_FIXTURE_new" }, quotaKeyHash(SCOPE_KEY)).detail).toBe("key");
  });

  test("a repair keeps the user's label and a disabled flag, and other sources", () => {
    const sources = { [GEMINI_QUOTA_SOURCE_ID]: { kind: "http", label: "Mine", url: "https://old.example/x", managementKey: "", enabled: false }, other: { kind: "cliproxy", url: "https://hub.example", managementKey: "", enabled: true } };
    const plan = planQuotaSource({ usageLimitSources: sources }, SOURCE, undefined);
    expect(plan.next?.[GEMINI_QUOTA_SOURCE_ID]).toMatchObject({ label: "Mine", enabled: false, url: geminiQuotaUrl(ADMIN_URL) });
    expect(plan.next?.other).toEqual(sources.other);
  });
});

describe("the sync writes the Gemini limits source", () => {
  test("it makes the source once, then leaves it alone, also after T3 blanks the key", async () => {
    const first = await run([POOL]);
    expect(first.find((i) => i.id === GEMINI_QUOTA_SOURCE_ID)?.status).toBe("updated");
    const written = (await settings()).usageLimitSources[GEMINI_QUOTA_SOURCE_ID];
    expect(written).toMatchObject({ kind: "http", url: `${ADMIN_URL}/t3/quota?provider=gemini`, managementKey: SCOPE_KEY, enabled: true });
    expect((await readFile(join(home, ".t3", "gateway", GEMINI_QUOTA_MARKER), "utf8")).trim()).toBe(quotaKeyHash(SCOPE_KEY));

    const before = await readFile(settingsPath, "utf8");
    expect((await run([POOL])).find((i) => i.id === GEMINI_QUOTA_SOURCE_ID)?.status).toBe("current");
    expect(await readFile(settingsPath, "utf8")).toBe(before);

    // T3 blanks a secret after it reads it: the next run must not write it again.
    const blanked = await settings();
    blanked.usageLimitSources[GEMINI_QUOTA_SOURCE_ID].managementKey = "";
    await writeFile(settingsPath, JSON.stringify(blanked));
    expect((await run([POOL])).find((i) => i.id === GEMINI_QUOTA_SOURCE_ID)?.status).toBe("current");
    expect((await settings()).usageLimitSources[GEMINI_QUOTA_SOURCE_ID].managementKey).toBe("");
  });

  test("a check run reports it and writes nothing", async () => {
    const items = await run([POOL], { check: true });
    expect(items.find((i) => i.id === GEMINI_QUOTA_SOURCE_ID)?.status).toBe("updated");
    expect((await settings()).usageLimitSources).toBeUndefined();
  });

  test("no Gemini app, or no quota source given: the settings have no usage limit source", async () => {
    await run([CLAUDE]);
    expect((await settings()).usageLimitSources).toBeUndefined();
    await run([POOL], { quotaSource: undefined });
    expect((await settings()).usageLimitSources).toBeUndefined();
  });

  test("a source the user added stays", async () => {
    await writeFile(settingsPath, JSON.stringify({ usageLimitSources: { mine: { kind: "cliproxy", url: "https://hub.example", managementKey: "", enabled: true } } }));
    await run([POOL]);
    const sources = (await settings()).usageLimitSources;
    expect(Object.keys(sources).sort()).toEqual([GEMINI_QUOTA_SOURCE_ID, "mine"]);
  });

  test("when the Gemini apps go away, our source and marker go; other sources stay", async () => {
    await writeFile(settingsPath, JSON.stringify({ usageLimitSources: { mine: { kind: "cliproxy", url: "https://hub.example", managementKey: "", enabled: true } } }));
    await run([POOL]);
    expect((await settings()).usageLimitSources[GEMINI_QUOTA_SOURCE_ID]).toBeDefined();
    const items = await run([CLAUDE]);
    expect(items.find((i) => i.id === GEMINI_QUOTA_SOURCE_ID)?.status).toBe("removed");
    expect(Object.keys((await settings()).usageLimitSources)).toEqual(["mine"]);
    await expect(readFile(join(home, ".t3", "gateway", GEMINI_QUOTA_MARKER), "utf8")).rejects.toThrow();
  });
});
