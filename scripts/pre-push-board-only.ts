// Reports whether every outgoing commit in a pre-push hook touches only TASKS.md.
// Runs with pure Bun and zero node_modules dependencies so board-only pushes
// (such as `git-base land`) can skip `typecheck` and `lint` after the privacy,
// identifier and secret scans pass.
//
// Exit codes:
//   0  at least one outgoing commit exists and every changed file is TASKS.md
//   1  non-board changes exist, no outgoing commits exist, or detection failed (fail closed)
import { outgoingCommits } from "./identifier-scan.ts";

const BOARD_PATH = "TASKS.md";

function git(root: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error("pre-push-board-only: git failed");
  return result.stdout.toString();
}

export function isBoardOnlyCommits(root: string, commits: string[]): boolean {
  if (commits.length === 0) return false;
  let sawBoardFile = false;
  for (const id of commits) {
    const output = git(root, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "-r",
      "--root",
      "-m",
      "--no-renames",
      "-z",
      id,
    ]);
    const files = output.split("\0").filter(Boolean);
    for (const file of files) {
      if (file !== BOARD_PATH) return false;
      sawBoardFile = true;
    }
  }
  return sawBoardFile;
}

export function isBoardOnlyPush(root: string, input: string, remote: string): boolean {
  const commits = outgoingCommits(root, input, remote);
  return isBoardOnlyCommits(root, commits);
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  try {
    if (args.length < 1 || !args[0]) return 1;
    const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
    const input = await Bun.stdin.text();
    return isBoardOnlyPush(root, input, args[0]) ? 0 : 1;
  } catch {
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main();
