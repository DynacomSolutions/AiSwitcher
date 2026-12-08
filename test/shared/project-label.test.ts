import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteOfFolder } from "../../src/shared/git-remote.ts";
import { claudeProjectHeaders, codexProjectArgs, labelFromRemoteUrl, projectLabelForLaunch, projectLaunchAdditions, validProjectLabel } from "../../src/shared/project-label.ts";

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
    expect(validProjectLabel("Acme/Widget")).toBe("acme/widget");
    expect(validProjectLabel("group/sub/widget")).toBe("group/sub/widget");
    for (const bad of ["widget", "", "/acme/widget", "acme/widget/", "acme//widget", "../widget", "acme/..", "a/.hidden", "a b/c", "acme/wid:get", "a/b/c/d", `${"x".repeat(101)}/repo`, "https://example.com/acme/widget", "~/work/widget", undefined, 3]) {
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
    expect(codexProjectArgs(withProvider)).toEqual(["-c", 'model_providers.ais-gateway.env_http_headers={"X-AIS-Project"="AIS_PROJECT_HEADER_VALUE"}']);
    expect(codexProjectArgs(`${withProvider}\n[model_providers.ais-gateway.env_http_headers]\n"X-Other" = "OTHER"\n`)).toEqual([]);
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
    expect(got.env).toEqual({ AIS_PROJECT_HEADER_VALUE: "acme/widget" });
    expect(got.args[0]).toBe("-c");
    expect(projectLaunchAdditions({ tool: "codex", label: "acme/widget", codexConfig: "model = \"x\"\n" })).toEqual({ env: {}, args: [] });
  });
  test("no label, or another tool, adds nothing", () => {
    expect(projectLaunchAdditions({ tool: "claude", label: undefined, claudeRouted: true })).toEqual({ env: {}, args: [] });
    expect(projectLaunchAdditions({ tool: "grok", label: "acme/widget" })).toEqual({ env: {}, args: [] });
  });
});

describe("labelFromRemoteUrl never turns a path into a label", () => {
  test("hosted repositories give org/repo in lower case", () => {
    expect(labelFromRemoteUrl("https://example.com/Acme/Widget.git")).toBe("acme/widget");
    expect(labelFromRemoteUrl("git@example.com:acme/widget.git")).toBe("acme/widget");
    expect(labelFromRemoteUrl("ssh://git@example.com:2222/acme/widget.git")).toBe("acme/widget");
    expect(labelFromRemoteUrl("https://example.com/group/sub/widget")).toBe("group/sub/widget");
  });

  test("a filesystem path, a deep ssh path, a file url and a drive give none", () => {
    for (const bad of [
      "user@host.example:/home/user/git/project.git",
      "host.example:~/git/project.git",
      "ssh://git@host.example/home/user/git/project.git",
      "ssh://git@host.example/srv/git/project",
      "file:///home/user/git/project.git",
      "file://host.example/acme/widget",
      "C:/work/project",
      "C:\\work\\project",
      "d:project/x",
      "https://example.com/a/b/c/d",
      "/srv/local/repo.git",
      "../relative/repo",
      "https://example.com/acme",
      "host.example:acme/widget/extra/deep.git",
      "ssh://host.example/~user/project",
    ]) {
      expect(labelFromRemoteUrl(bad)).toBeUndefined();
    }
  });

  test("a checkout whose origin is a path gives no label", () => {
    expect(projectLabelForLaunch(checkout("user@host.example:/home/user/git/project.git").work, {})).toBeUndefined();
    expect(projectLabelForLaunch(checkout("file:///var/git/project.git").work, {})).toBeUndefined();
  });
});

describe("the Claude header line is removed on every launch and added only when routed with a label", () => {
  const parent = { ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1\nX-AIS-Project: other/repo" };
  test("a launch not routed through the gateway drops the inherited label and keeps the user's lines", () => {
    expect(projectLaunchAdditions({ tool: "claude", label: "acme/widget", claudeRouted: false, env: parent }).env).toEqual({ ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1" });
  });
  test("a routed launch with no label drops the parent's label", () => {
    expect(projectLaunchAdditions({ tool: "claude", label: undefined, claudeRouted: true, env: parent }).env).toEqual({ ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1" });
  });
  test("a routed launch with a label replaces the parent's label", () => {
    expect(projectLaunchAdditions({ tool: "claude", label: "acme/widget", claudeRouted: true, env: parent }).env).toEqual({ ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1\nX-AIS-Project: acme/widget" });
  });
  test("nothing left unsets the variable; an untouched value is not rewritten", () => {
    const alone = projectLaunchAdditions({ tool: "claude", label: undefined, claudeRouted: false, env: { ANTHROPIC_CUSTOM_HEADERS: "X-AIS-Project: other/repo" } }).env;
    expect("ANTHROPIC_CUSTOM_HEADERS" in alone && alone.ANTHROPIC_CUSTOM_HEADERS === undefined).toBe(true);
    expect(projectLaunchAdditions({ tool: "claude", label: undefined, claudeRouted: false, env: { ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1" } }).env).toEqual({});
    expect(projectLaunchAdditions({ tool: "claude", label: undefined, claudeRouted: true, env: {} }).env).toEqual({});
  });
});

describe("Codex uses its own variable, so a nested launch reports its own repository", () => {
  test("the variable the header reads is never the pod override", () => {
    const { work } = checkout("git@example.com:acme/inner.git");
    const codex = projectLaunchAdditions({ tool: "codex", label: "acme/outer", codexConfig: "[model_providers.ais-gateway]\nname = \"x\"\n" });
    expect(Object.keys(codex.env)).toEqual(["AIS_PROJECT_HEADER_VALUE"]);
    // The environment Codex hands to a wrapper started inside it: the outer label is in the header variable only.
    expect(projectLabelForLaunch(work, { AIS_PROJECT_HEADER_VALUE: "acme/outer" })).toBe("acme/inner");
  });
});

describe("a parent's label never reaches a provider through another tool", () => {
  const outer = { ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1\nX-AIS-Project: outer/repo" };
  const alone = { ANTHROPIC_CUSTOM_HEADERS: "X-AIS-Project: outer/repo" };
  for (const tool of ["pi", "opencode", "codex", "zai", "kimi", "grok"]) {
    test(`${tool}: the wrapper's own line is removed, the user's lines stay`, () => {
      expect(projectLaunchAdditions({ tool, label: "acme/widget", env: outer }).env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-Own: 1");
    });
    test(`${tool}: the variable is unset when the label was the only line`, () => {
      const got = projectLaunchAdditions({ tool, label: undefined, env: alone }).env;
      expect("ANTHROPIC_CUSTOM_HEADERS" in got && got.ANTHROPIC_CUSTOM_HEADERS === undefined).toBe(true);
    });
    test(`${tool}: an inherited Codex header variable is unset unless this launch sets its own`, () => {
      const got = projectLaunchAdditions({ tool: tool === "codex" ? "codex" : tool, label: undefined, env: { AIS_PROJECT_HEADER_VALUE: "outer/repo" } }).env;
      expect("AIS_PROJECT_HEADER_VALUE" in got && got.AIS_PROJECT_HEADER_VALUE === undefined).toBe(true);
    });
  }
  test("a hand-written name in other case and spacing is removed", () => {
    expect(projectLaunchAdditions({ tool: "pi", label: undefined, env: { ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1\nx-ais-PROJECT : outer/repo" } }).env.ANTHROPIC_CUSTOM_HEADERS).toBe("X-Own: 1");
    expect(claudeProjectHeaders(undefined, "  X-AIS-PROJECT:outer/repo")).toBeUndefined();
    expect(claudeProjectHeaders(undefined, "X-Ais-Projectile: keep")).toBe("X-Ais-Projectile: keep");
  });
  test("a Codex launch that sets its override gets its own label, not the parent's", () => {
    const got = projectLaunchAdditions({ tool: "codex", label: "acme/widget", codexConfig: "[model_providers.ais-gateway]\n", env: { AIS_PROJECT_HEADER_VALUE: "outer/repo" } });
    expect(got.env.AIS_PROJECT_HEADER_VALUE).toBe("acme/widget");
  });
});

describe("gateway-routed non-Claude/Codex wrapped CLIs inject X-AIS-Project", () => {
  for (const tool of ["pi", "opencode", "kimi", "zai"]) {
    test(`${tool}: injects ANTHROPIC_CUSTOM_HEADERS and AIS_PROJECT_HEADER_VALUE when gatewayRouted is true`, () => {
      const got = projectLaunchAdditions({
        tool,
        label: "acme/widget",
        gatewayRouted: true,
        env: { ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1\nX-AIS-Project: outer/repo" },
      });
      expect(got.env).toEqual({
        ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1\nX-AIS-Project: acme/widget",
        AIS_PROJECT_HEADER_VALUE: "acme/widget",
      });
      expect(got.args).toEqual([]);
    });
  }

  test("grok: sets AIS_PROJECT_HEADER_VALUE when gatewayRouted is true and strips leaked Anthropic header", () => {
    const got = projectLaunchAdditions({
      tool: "grok",
      label: "acme/widget",
      gatewayRouted: true,
      env: { ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1\nX-AIS-Project: outer/repo" },
    });
    expect(got.env).toEqual({
      ANTHROPIC_CUSTOM_HEADERS: "X-Own: 1",
      AIS_PROJECT_HEADER_VALUE: "acme/widget",
    });
    expect(got.args).toEqual([]);
  });
});
