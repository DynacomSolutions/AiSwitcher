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
const folder = (name: string, text?: string): string => {
  const d = join(root, name);
  mkdirSync(d, { recursive: true });
  if (text !== undefined) writeFileSync(join(d, "ais-browser-token"), `${text}\n`);
  return d;
};

test("the credential of the identity folder becomes AIS_BROWSER_AGENT_TOKEN", async () => {
  expect(await kimiBrowserEnv(folder("own", OWN), {})).toEqual({ AIS_BROWSER_AGENT_TOKEN: OWN });
});

test("the pod file applies when the folder has none, and the folder wins when it has one", async () => {
  const pod = join(root, "pod-file");
  writeFileSync(pod, "aisg_SYNTHETIC_FIXTURE_pod\n");
  expect(await kimiBrowserEnv(folder("none"), { AIS_BROWSER_AGENT_TOKEN_FILE: pod })).toEqual({ AIS_BROWSER_AGENT_TOKEN: "aisg_SYNTHETIC_FIXTURE_pod" });
  expect(await kimiBrowserEnv(folder("own2", OWN), { AIS_BROWSER_AGENT_TOKEN_FILE: pod })).toEqual({ AIS_BROWSER_AGENT_TOKEN: OWN });
});

test("with no credential the key is set to undefined, so an inherited value never reaches the child", async () => {
  const extra = await kimiBrowserEnv(folder("empty", ""), { AIS_BROWSER_AGENT_TOKEN: PARENT });
  expect(Object.keys(extra)).toEqual(["AIS_BROWSER_AGENT_TOKEN"]);
  expect(extra.AIS_BROWSER_AGENT_TOKEN).toBeUndefined();
  const saved = process.env.AIS_BROWSER_AGENT_TOKEN;
  process.env.AIS_BROWSER_AGENT_TOKEN = PARENT;
  try {
    expect(buildEnvp(buildChildEnv(extra)).some((e) => e.startsWith("AIS_BROWSER_AGENT_TOKEN="))).toBe(false);
    // A launch with its own credential replaces the inherited one.
    const own = buildEnvp(buildChildEnv(await kimiBrowserEnv(folder("own3", OWN), {}))).filter((e) => e.startsWith("AIS_BROWSER_AGENT_TOKEN="));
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
