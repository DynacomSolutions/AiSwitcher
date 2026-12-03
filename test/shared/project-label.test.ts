import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteOfFolder } from "../../src/shared/git-remote.ts";
import { claudeProjectHeaders, codexProjectArgs, projectLabelForLaunch, projectLaunchAdditions, validProjectLabel } from "../../src/shared/project-label.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A synthetic checkout: `<root>/work/.git/{HEAD,objects,config}` with the given origin url. */
function checkout(url: string | undefined): { root: string; work: string } {
  const root = mkdtempSync(join(process.env.AIS_TEST_SCRATCH ?? tmpdir(), "ais-project-label-"));
  made.push(root);
  const work = join(root, "work");
  mkdirSync(join(work, ".git", "objects"), { recursive: true });
  mkdirSync(join(work, "src", "deep"), { recursive: true });
  writeFileSync(join(work, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(work, ".git", "config"), url ? `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n` : "[core]\n\tbare = false\n");
  return { root, work };
}

describe("validProjectLabel", () => {
  test("accepts org/repo shapes only", () => {
    expect(validProjectLabel("acme/widget")).toBe("acme/widget");
    expect(validProjectLabel(" acme/widget.v2 ")).toBe("acme/widget.v2");
    expect(validProjectLabel("group/sub/widget")).toBe("group/sub/widget");
    for (const bad of ["widget", "", "/acme/widget", "acme/widget/", "acme//widget", "../widget", "acme/..", "a/.hidden", "a b/c", "acme/wid:get", "a/b/c/d/e", `${"x".repeat(101)}/repo`, "https://example.com/acme/widget", "~/work/widget", undefined, 3]) {
      expect(validProjectLabel(bad as string)).toBeUndefined();
    }
  });
});

describe("projectLabelForLaunch", () => {
  test("reads the origin remote of the folder and of any folder below it, as org/repo without the host", () => {
    const { work } = checkout("https://example.com/acme/widget.git");
    expect(projectLabelForLaunch(work, {})).toBe("acme/widget");
    expect(projectLabelForLaunch(join(work, "src", "deep"), {})).toBe("acme/widget");
    expect(remoteOfFolder(work)?.host).toBe("example.com");
  });

  test("no origin, no repository or a relative path gives no label", () => {
    expect(projectLabelForLaunch(checkout(undefined).work, {})).toBeUndefined();
    const bare = mkdtempSync(join(tmpdir(), "ais-no-git-"));
    made.push(bare);
    expect(projectLabelForLaunch(bare, {})).toBeUndefined();
    expect(projectLabelForLaunch("relative/path", {})).toBeUndefined();
    expect(projectLabelForLaunch("", {})).toBeUndefined();
  });

  test("a valid inherited AIS_PROJECT_LABEL wins, an invalid one is ignored", () => {
    const { work } = checkout("git@example.com:acme/widget.git");
    expect(projectLabelForLaunch(work, { AIS_PROJECT_LABEL: "acme/pod-repo" })).toBe("acme/pod-repo");
    expect(projectLabelForLaunch(work, { AIS_PROJECT_LABEL: "/var/work/secret" })).toBe("acme/widget");
  });
});

describe("how the label reaches each tool", () => {
  test("Claude: one header line, the caller's own lines kept, an older value replaced", () => {
    expect(claudeProjectHeaders("acme/widget", undefined)).toBe("X-AIS-Project: acme/widget");
    expect(claudeProjectHeaders("acme/widget", "X-Own: 1\nx-ais-project: old/value\n")).toBe("X-Own: 1\nX-AIS-Project: acme/widget");
  });

  test("Codex: an inline table for the gateway provider, only when the folder has that provider and no headers table of its own", () => {
    const withProvider = 'model_provider = "ais-gateway"\n[model_providers.ais-gateway]\nname = "AIS Gateway"\nbase_url = "http://127.0.0.1:1/v1"\n';
    expect(codexProjectArgs(withProvider)).toEqual(["-c", 'model_providers.ais-gateway.env_http_headers={"X-AIS-Project"="AIS_PROJECT_LABEL"}']);
    expect(codexProjectArgs('chatgpt_base_url = "http://127.0.0.1:1"\n')).toEqual([]);
    expect(codexProjectArgs(`${withProvider}env_http_headers = { "X-Other" = "OTHER" }\n`)).toEqual([]);
    expect(codexProjectArgs(undefined)).toEqual([]);
  });
});

describe("projectLaunchAdditions", () => {
  const codexConfig = "[model_providers.ais-gateway]\nname = \"AIS Gateway\"\n";
  test("Claude gets the header only on a gateway-routed folder", () => {
    expect(projectLaunchAdditions({ tool: "claude", label: "acme/widget", claudeRouted: true, env: { ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1" } })).toEqual({ env: { ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1\nX-AIS-Project: acme/widget" }, args: [] });
    expect(projectLaunchAdditions({ tool: "claude", label: "acme/widget", claudeRouted: false })).toEqual({ env: {}, args: [] });
  });
  test("Codex gets the env and the override only with the gateway provider", () => {
    const got = projectLaunchAdditions({ tool: "codex", label: "acme/widget", codexConfig });
    expect(got.env).toEqual({ AIS_PROJECT_LABEL: "acme/widget" });
    expect(got.args[0]).toBe("-c");
    expect(projectLaunchAdditions({ tool: "codex", label: "acme/widget", codexConfig: "model = \"x\"\n" })).toEqual({ env: {}, args: [] });
  });
  test("no label, or another tool, adds nothing", () => {
    expect(projectLaunchAdditions({ tool: "claude", label: undefined, claudeRouted: true })).toEqual({ env: {}, args: [] });
    expect(projectLaunchAdditions({ tool: "grok", label: "acme/widget" })).toEqual({ env: {}, args: [] });
  });
});
