import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kimiBrowserEnv } from "../../src/shared/kimi-browser-env.ts";
import { buildChildEnv } from "../../src/shared/exec.ts";
import { buildEnvp } from "../../src/shared/execve.ts";

const root = mkdtempSync(join(tmpdir(), "ais-kimi-env-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const OWN = "aisg_SYNTHETIC_FIXTURE_kimi_own";
const PARENT = "aisg_SYNTHETIC_FIXTURE_parent";
const noRegistry = { loadFile: async () => ({ version: 1 as const, identities: [] }) };
const folder = (name: string, text?: string): string => {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  if (text !== undefined) writeFileSync(join(d, "ais-browser-token"), `${text}\n`);
  return d;
};

test("the credential of the identity folder becomes AIS_BROWSER_AGENT_TOKEN", async () => {
  expect(await kimiBrowserEnv(folder("own", OWN), {}, noRegistry)).toEqual({ AIS_BROWSER_AGENT_TOKEN: OWN });
});

test("the pod file applies when the folder has none, and the folder wins when it has one", async () => {
  const pod = join(root, "pod-file");
  writeFileSync(pod, "aisg_SYNTHETIC_FIXTURE_pod\n");
  expect(await kimiBrowserEnv(folder("none"), { AIS_BROWSER_AGENT_TOKEN_FILE: pod }, noRegistry)).toEqual({ AIS_BROWSER_AGENT_TOKEN: "aisg_SYNTHETIC_FIXTURE_pod" });
  expect(await kimiBrowserEnv(folder("own2", OWN), { AIS_BROWSER_AGENT_TOKEN_FILE: pod }, noRegistry)).toEqual({ AIS_BROWSER_AGENT_TOKEN: OWN });
});

test("a registered identity with no token of its own never gets the pod token", async () => {
  const pod = join(root, "pod-file-2");
  writeFileSync(pod, "aisg_SYNTHETIC_FIXTURE_pod\n");
  const dir = folder("registered");
  const registry = { loadFile: async () => ({ version: 1 as const, identities: [{ name: "reg", aliases: [], configDir: dir }] as any }) };
  const extra = await kimiBrowserEnv(dir, { AIS_BROWSER_AGENT_TOKEN_FILE: pod }, registry);
  expect(Object.keys(extra)).toEqual(["AIS_BROWSER_AGENT_TOKEN"]);
  expect(extra.AIS_BROWSER_AGENT_TOKEN).toBeUndefined();
  // An unreadable registry is no licence for the pod token either.
  const broken = { loadFile: async () => { throw new Error("bad registry"); } };
  expect((await kimiBrowserEnv(folder("broken"), { AIS_BROWSER_AGENT_TOKEN_FILE: pod }, broken)).AIS_BROWSER_AGENT_TOKEN).toBeUndefined();
  // A folder that is in no registry still gets the pod token.
  expect(await kimiBrowserEnv(folder("other"), { AIS_BROWSER_AGENT_TOKEN_FILE: pod }, registry)).toEqual({ AIS_BROWSER_AGENT_TOKEN: "aisg_SYNTHETIC_FIXTURE_pod" });
});

test("with no credential the key is set to undefined, so an inherited value never reaches the child", async () => {
  const extra = await kimiBrowserEnv(folder("empty", ""), { AIS_BROWSER_AGENT_TOKEN: PARENT }, noRegistry);
  expect(Object.keys(extra)).toEqual(["AIS_BROWSER_AGENT_TOKEN"]);
  expect(extra.AIS_BROWSER_AGENT_TOKEN).toBeUndefined();
  const saved = process.env.AIS_BROWSER_AGENT_TOKEN;
  process.env.AIS_BROWSER_AGENT_TOKEN = PARENT;
  try {
    expect(buildEnvp(buildChildEnv(extra)).some((e) => e.startsWith("AIS_BROWSER_AGENT_TOKEN="))).toBe(false);
    // A launch with its own credential replaces the inherited one.
    const own = buildEnvp(buildChildEnv(await kimiBrowserEnv(folder("own3", OWN), {}, noRegistry))).filter((e) => e.startsWith("AIS_BROWSER_AGENT_TOKEN="));
    expect(own).toEqual([`AIS_BROWSER_AGENT_TOKEN=${OWN}`]);
  } finally {
    if (saved === undefined) delete process.env.AIS_BROWSER_AGENT_TOKEN;
    else process.env.AIS_BROWSER_AGENT_TOKEN = saved;
  }
});

test("the wrapper sets it for kimi only, in the env of the launch and never in argv", () => {
  const src = readFileSync(join(import.meta.dir, "..", "..", "src", "shared", "run-wrapper.ts"), "utf8");
  expect(src).toContain('cfg.toolName === "kimi" ? await kimiBrowserEnv(resolved.configDirValue)');
  expect(src).not.toMatch(/launchArgs[^\n]*kimiBrowserEnv/);
});

test("a T3 gateway folder reads the token from the identity's own folder, as the headers helper does", async () => {
  const idDir = folder("t3-identity", OWN);
  const gateway = join(root, "t3-home", "gateway");
  const t3Folder = join(gateway, "t3-kimi-reg-acp");
  mkdirSync(t3Folder, { recursive: true });
  const registry = { t3Gateway: gateway, loadFile: async () => ({ version: 1 as const, identities: [{ name: "reg", aliases: [], configDir: idDir }] as any }) };
  expect(await kimiBrowserEnv(t3Folder, {}, registry)).toEqual({ AIS_BROWSER_AGENT_TOKEN: OWN });
  // The identity has no token file: the T3 folder gets none, and never the pod token.
  const pod = join(root, "pod-file-3");
  writeFileSync(pod, "aisg_SYNTHETIC_FIXTURE_pod\n");
  const bare = { t3Gateway: gateway, loadFile: async () => ({ version: 1 as const, identities: [{ name: "reg", aliases: [], configDir: folder("t3-identity-bare") }] as any }) };
  expect((await kimiBrowserEnv(t3Folder, { AIS_BROWSER_AGENT_TOKEN_FILE: pod }, bare)).AIS_BROWSER_AGENT_TOKEN).toBeUndefined();
});
