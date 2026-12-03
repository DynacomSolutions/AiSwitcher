import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installHooks } from "../scripts/install-privacy-hooks.ts";
import { isBoardOnlyCommits, isBoardOnlyPush } from "../scripts/pre-push-board-only.ts";

const directories: string[] = [];
const repoScriptsDir = resolve(import.meta.dir, "../scripts");
const zero = "0".repeat(40);
const privateHome = ["", "home", ["synthetic", "private", "person"].join("-"), "project"].join("/");

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), "pre-push-board-test-"));
  directories.push(path);
  return path;
}

function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

function initRepoWithRemote(): { root: string; remote: string; base: string } {
  const root = directory();
  const remote = directory();
  git(remote, "init", "--bare");
  git(root, "init", "--initial-branch=main");
  git(root, "config", "user.name", "Synthetic Fixture");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "commit.gpgsign", "false");
  git(root, "config", "core.hooksPath", join(root, ".git", "hooks"));
  writeFileSync(join(root, "TASKS.md"), "# Board\n");
  writeFileSync(join(root, "README.md"), "# Example\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "chore: initial fixture");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-u", "origin", "main");
  const base = git(root, "rev-parse", "HEAD");
  return { root, remote, base };
}

function copyHookScripts(root: string): void {
  const targetScripts = join(root, "scripts");
  mkdirSync(targetScripts, { recursive: true });
  for (const name of [
    "privacy-check.ts",
    "identifier-scan.ts",
    "identifier-allowlist.ts",
    "identifier-tlds.ts",
    "secret-scan.ts",
    "pre-push-board-only.ts",
  ]) {
    copyFileSync(join(repoScriptsDir, name), join(targetScripts, name));
  }
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("isBoardOnlyCommits and isBoardOnlyPush", () => {
  test("returns true when one or more outgoing commits touch only TASKS.md", () => {
    const { root, base } = initRepoWithRemote();
    writeFileSync(join(root, "TASKS.md"), "# Board\n- row 1\n");
    git(root, "add", "TASKS.md");
    git(root, "commit", "-m", "docs(board): update row 1");
    const first = git(root, "rev-parse", "HEAD");

    writeFileSync(join(root, "TASKS.md"), "# Board\n- row 1\n- row 2\n");
    git(root, "add", "TASKS.md");
    git(root, "commit", "-m", "docs(board): update row 2");
    const second = git(root, "rev-parse", "HEAD");

    expect(isBoardOnlyCommits(root, [first])).toBe(true);
    expect(isBoardOnlyCommits(root, [first, second])).toBe(true);
    expect(isBoardOnlyPush(root, `refs/heads/main ${second} refs/heads/main ${base}\n`, "origin")).toBe(true);
    // New branch push (zero previous SHA) also resolves only the new board commits.
    expect(isBoardOnlyPush(root, `refs/heads/board-only ${second} refs/heads/board-only ${zero}\n`, "origin")).toBe(true);
  });

  test("returns false for mixed commits, nested TASKS.md, empty commits, or deletions", () => {
    const { root, base } = initRepoWithRemote();

    writeFileSync(join(root, "TASKS.md"), "# Board\n- mixed\n");
    writeFileSync(join(root, "README.md"), "# Example\nchanged\n");
    git(root, "add", "TASKS.md", "README.md");
    git(root, "commit", "-m", "chore: mixed change");
    const mixed = git(root, "rev-parse", "HEAD");
    expect(isBoardOnlyCommits(root, [mixed])).toBe(false);
    expect(isBoardOnlyPush(root, `refs/heads/main ${mixed} refs/heads/main ${base}\n`, "origin")).toBe(false);

    // Nested docs/TASKS.md is not root TASKS.md.
    git(root, "reset", "--hard", base);
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "TASKS.md"), "# Nested\n");
    git(root, "add", "docs/TASKS.md");
    git(root, "commit", "-m", "docs: nested tasks file");
    const nested = git(root, "rev-parse", "HEAD");
    expect(isBoardOnlyCommits(root, [nested])).toBe(false);

    // Empty commit has no changed files.
    git(root, "reset", "--hard", base);
    git(root, "commit", "--allow-empty", "-m", "chore: empty");
    const empty = git(root, "rev-parse", "HEAD");
    expect(isBoardOnlyCommits(root, [empty])).toBe(false);

    // Deletion sends zero outgoing commits.
    expect(isBoardOnlyPush(root, `delete ${zero} refs/heads/old ${base}\n`, "origin")).toBe(false);
  });
});

describe("pre-push hook integration without node_modules", () => {
  test("board-only push skips typecheck and lint while still running privacy and identifier scans", () => {
    const { root, remote, base } = initRepoWithRemote();
    copyHookScripts(root);
    const typecheckMarker = join(root, "typecheck-ran");
    const lintMarker = join(root, "lint-ran");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "synthetic-board-push-test",
        scripts: {
          typecheck: "touch typecheck-ran && exit 1",
          lint: "touch lint-ran && exit 1",
        },
      }),
    );
    git(root, "add", "scripts", "package.json");
    git(root, "commit", "-m", "chore: add hook scripts");
    git(root, "push", "origin", "main");
    const syncedBase = git(root, "rev-parse", "HEAD");
    expect(syncedBase).not.toBe(base);

    // Install real v3 hooks using the real bun binary; no node_modules exists in root.
    installHooks(root, process.execPath);
    expect(existsSync(join(root, "node_modules"))).toBe(false);

    // 1. Clean TASKS.md-only push passes without invoking typecheck or lint.
    writeFileSync(join(root, "TASKS.md"), "# Board\n- clean board update\n");
    git(root, "add", "TASKS.md");
    git(root, "-c", "core.hooksPath=/dev/null", "commit", "-m", "docs(board): clean update");
    const boardHead = git(root, "rev-parse", "HEAD");
    const hook = join(root, ".git", "hooks", "pre-push");
    const cleanPush = Bun.spawnSync([hook, "origin", remote], {
      cwd: root,
      stdin: Buffer.from(`refs/heads/main ${boardHead} refs/heads/main ${syncedBase}\n`),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(cleanPush.exitCode).toBe(0);
    expect(existsSync(typecheckMarker)).toBe(false);
    expect(existsSync(lintMarker)).toBe(false);

    // 2. TASKS.md-only push with a privacy violation is STILL blocked by the scans.
    // Bypass pre-commit in this synthetic fixture so we specifically exercise pre-push.
    writeFileSync(join(root, "TASKS.md"), `# Board\n- leak ${privateHome}\n`);
    git(root, "add", "TASKS.md");
    git(root, "-c", "core.hooksPath=/dev/null", "commit", "-m", "docs(board): leaky update");
    const leakyHead = git(root, "rev-parse", "HEAD");
    const leakyPush = Bun.spawnSync([hook, "origin", remote], {
      cwd: root,
      stdin: Buffer.from(`refs/heads/main ${leakyHead} refs/heads/main ${boardHead}\n`),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(leakyPush.exitCode).toBe(1);
    expect(leakyPush.stderr.toString()).toContain("identifying-home-path");
    expect(existsSync(typecheckMarker)).toBe(false);
  }, { timeout: 15000 });

  test("non-board push still enforces typecheck and lint", () => {
    const { root, remote } = initRepoWithRemote();
    copyHookScripts(root);
    const typecheckMarker = join(root, "typecheck-ran");
    const lintMarker = join(root, "lint-ran");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "synthetic-code-push-test",
        scripts: {
          typecheck: "touch typecheck-ran && exit 1",
          lint: "touch lint-ran && exit 0",
        },
      }),
    );
    git(root, "add", "scripts", "package.json");
    git(root, "commit", "-m", "chore: add hook scripts");
    git(root, "push", "origin", "main");
    const syncedBase = git(root, "rev-parse", "HEAD");
    installHooks(root, process.execPath);

    // Code change triggers typecheck (and fails when typecheck fails).
    writeFileSync(join(root, "README.md"), "# Example\ncode-adjacent change\n");
    git(root, "add", "README.md");
    git(root, "-c", "core.hooksPath=/dev/null", "commit", "-m", "docs: update readme");
    const codeHead = git(root, "rev-parse", "HEAD");
    const hook = join(root, ".git", "hooks", "pre-push");
    const failingPush = Bun.spawnSync([hook, "origin", remote], {
      cwd: root,
      stdin: Buffer.from(`refs/heads/main ${codeHead} refs/heads/main ${syncedBase}\n`),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(failingPush.exitCode).toBe(1);
    expect(existsSync(typecheckMarker)).toBe(true);
    expect(existsSync(lintMarker)).toBe(false);

    // When typecheck passes, lint also runs and push succeeds.
    rmSync(typecheckMarker);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "synthetic-code-push-test",
        scripts: {
          typecheck: "touch typecheck-ran && exit 0",
          lint: "touch lint-ran && exit 0",
        },
      }),
    );
    git(root, "add", "package.json");
    git(root, "-c", "core.hooksPath=/dev/null", "commit", "-m", "chore: make typecheck pass");
    const passingHead = git(root, "rev-parse", "HEAD");
    const passingPush = Bun.spawnSync([hook, "origin", remote], {
      cwd: root,
      stdin: Buffer.from(`refs/heads/main ${passingHead} refs/heads/main ${syncedBase}\n`),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(passingPush.exitCode).toBe(0);
    expect(existsSync(typecheckMarker)).toBe(true);
    expect(existsSync(lintMarker)).toBe(true);
  }, { timeout: 15000 });

  test("installHooks upgrades an unmodified v2 managed hook in place without chaining v2 as previous", () => {
    const root = directory();
    git(root, "init", "--initial-branch=main");
    git(root, "config", "core.hooksPath", join(root, ".git", "hooks"));
    const hooks = join(root, ".git", "hooks");
    const quote = (text: string): string => `'${text.replace(/'/g, "'\\''")}'`;
    const b = quote(process.execPath);
    const prevCommit = join(hooks, "pre-commit.before-privacy");
    const prevPush = join(hooks, "pre-push.before-privacy");
    writeFileSync(
      join(hooks, "pre-commit"),
      `#!/bin/sh\n# AIS privacy guard v2\nset -u\nprevious=${quote(prevCommit)}\n\nif [ -x "$previous" ]; then\n  "$previous" "$@" || exit "$?"\nfi\n${b} run scripts/privacy-check.ts --local --staged || exit "$?"\n${b} run scripts/identifier-scan.ts --staged || exit "$?"\n${b} run scripts/secret-scan.ts --staged\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(hooks, "pre-push"),
      `#!/bin/sh\n# AIS privacy guard v2\nset -u\nprevious=${quote(prevPush)}\n\numask 077\ninput=$(mktemp) || exit 2\ntrap 'rm -f "$input"' EXIT\ntrap 'exit 2' HUP INT TERM\ncat > "$input" || exit 2\nif [ -x "$previous" ]; then\n  "$previous" "$@" < "$input" || exit "$?"\nfi\n${b} run scripts/privacy-check.ts --local --pre-push "$@" < "$input" || exit "$?"\n${b} run scripts/identifier-scan.ts --pre-push "$@" < "$input" || exit "$?"\n${b} run scripts/secret-scan.ts --pre-push "$@" < "$input" || exit "$?"\n${b} run typecheck < /dev/null || exit "$?"\n${b} run lint < /dev/null\n`,
      { mode: 0o755 },
    );

    installHooks(root, process.execPath);
    expect(existsSync(prevPush)).toBe(false);
    expect(existsSync(prevCommit)).toBe(false);
    expect(readFileSync(join(hooks, "pre-push"), "utf8")).toContain("# AIS privacy guard v3");
    expect(readFileSync(join(hooks, "pre-push"), "utf8")).toContain("scripts/pre-push-board-only.ts");
  }, { timeout: 15000 });
});
