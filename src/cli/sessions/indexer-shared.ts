import { truncateLabel } from "../resume/label.ts";

/**
 * Shared types for the incremental session indexers (Claude and Codex).
 *
 * An indexer is a pure function: previous state + new lines in, new state out. It does no I/O. The state is
 * flat JSON (strings, numbers, booleans), so it fits the `scan_state` column. Feeding a file in any number of
 * chunks, each cut at a line end and fed in order, gives the same state as one pass over the whole file.
 */

/** New lines of one session file. `lines` hold no "\n". A chunk is cut at line ends. */
export interface IndexChunk {
  /** Byte offset of the first line. Must equal the end of the previous chunk (0 for the first one). */
  startOffset: number;
  /** Byte offset after the last line, including its "\n". The caller knows it from the part range. */
  endOffset: number;
  lines: Iterable<string>;
}

/** The index fields the design names. Times are epoch milliseconds, as in `SessionTreeRow`. */
export interface SessionIndexFields {
  /** Tree node id. For Claude subagents `<parent>/<agentId>`. */
  sessionRef: string;
  parentRef: string | null;
  agentName: string | null;
  /** At most 72 characters, plain text. Null while the file holds no title source. */
  title: string | null;
  cwd: string | null;
  /** `org/repo` of the working folder, null when the folder is not a repository folder. */
  project: string | null;
  model: string | null;
  startedAt: number | null;
  /** Time of the last record. Null when no record has a time: the caller then uses the ingest time. */
  updatedAt: number | null;
  messageCount: number;
  /** Bytes the state covers. Goes to `indexed_bytes`. */
  indexedBytes: number;
  indexedLines: number;
}

/** A chunk does not continue the state: the writer must resend from `expected`. */
export class IndexOffsetError extends Error {
  constructor(
    readonly expected: number,
    readonly got: number,
  ) {
    super(`index chunk starts at byte ${got}, the state ends at byte ${expected}`);
    this.name = "IndexOffsetError";
  }
}

export function checkChunk(covered: number, chunk: IndexChunk): void {
  if (chunk.startOffset !== covered) throw new IndexOffsetError(covered, chunk.startOffset);
  if (!Number.isSafeInteger(chunk.endOffset) || chunk.endOffset < chunk.startOffset) {
    throw new RangeError("index chunk endOffset must be a whole number, not before startOffset");
  }
}

/** A label as the tree shows it: one line, at most 72 characters. Empty text gives "". */
export const label = truncateLabel;

const ORG_SEGMENT = /^(?!\.)[A-Za-z0-9._-]{1,100}$/;
const REPO_SEGMENT = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}|\.[A-Za-z0-9_-][A-Za-z0-9._-]{0,98})$/;

// Tooling and documentation folders that are never an owner or a repository.
const NOT_A_REPO = /^(?:\.git|\.gitignore|\.worktrees|\.base|node_modules(?:\..*)?|creating-and-managing-repositories)$/u;

const validPair = (org: string | undefined, repo: string | undefined): string | null => {
  // A bare mirror folder `repo.git` names the repository `repo`.
  const name = repo && repo.length > 4 && repo.endsWith(".git") ? repo.slice(0, -4) : repo;
  return org && name && !org.includes(".") && !NOT_A_REPO.test(org.toLowerCase()) && !NOT_A_REPO.test(name.toLowerCase()) && ORG_SEGMENT.test(org) && REPO_SEGMENT.test(name)
    ? `${org}/${name}`
    : null;
};

/**
 * `org/repo` from a working folder of the repository layout: a task worktree
 * (`.../repositories/.worktrees/<org>/<task>/<repo>`, also `.base`) or a mirror or clone
 * (`.../repositories/<org>/<repo>`). Anything deeper inside the repository still names it.
 *
 * `.worktrees` counts as the task layout ONLY directly under `repositories`. Any other `.worktrees` folder is a repo-local worktree
 * (`<repo>/.worktrees/<task>/...`): the folder before it names the repository, and it resolves to `<org>/<repo>` only when
 * `context.repoOwners` says exactly one known owner has that repository. Without that evidence the folder gives no label.
 */
export function projectFromCwd(cwd: string | null | undefined, context?: { readonly repoOwners?: ReadonlyMap<string, string> }): string | null {
  if (!cwd) return null;
  const parts = cwd.split("/").filter((part) => part !== "");
  // `repositories` first: a repo-local `.../repositories/<org>/<repo>/.worktrees/<branch>/<subdir>` still names the repository.
  const repos = parts.indexOf("repositories");
  if (repos !== -1) {
    const org = parts[repos + 1];
    const repo = parts[repos + 2];
    if (org && !org.startsWith(".") && repo && repo !== ".base" && repo !== ".worktrees") return validPair(org, repo);
  }
  const wt = parts.indexOf(".worktrees");
  if (wt === -1) return null;
  if (wt > 0 && parts[wt - 1] === "repositories") {
    const [org, task, repo] = [parts[wt + 1], parts[wt + 2], parts[wt + 3]];
    if (!org || !task || !repo || org.startsWith(".") || repo === ".base" || repo === ".worktrees" || repo === "node_modules") return null;
    return validPair(org, repo);
  }
  // A repo-local worktree: the folder before `.worktrees` is the repository name.
  const repoName = wt > 0 ? parts[wt - 1] : undefined;
  const owner = repoName === undefined ? undefined : context?.repoOwners?.get(repoName.toLowerCase());
  return owner === undefined || repoName === undefined ? null : validPair(owner, repoName);
}
