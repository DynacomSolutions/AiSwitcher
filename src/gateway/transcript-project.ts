import { validProjectLabel } from "../shared/project-label.ts";

/**
 * The project of a request from the transcript archive (`ais_transcript_file`), the stored data that does not depend on the session
 * enrichment loop. One clear merge rule, used by the pod rollup and by the memory store alike:
 *
 *  1. `X-AIS-Project` on the request (the ledger `project` column) wins.
 *  2. Else the session record (`ais_session_file` cwd or project), joined by (provider, session_key).
 *  3. Else the archive file of the same session: (tool = provider, session_id = session_key), newest generation. Its `project_key`
 *     is the encoded working folder of a Claude session (see `decodeClaudeProjectKey`: read only against labels already reported).
 *  4. Else, for a request with NO session id (every request before 22 Nov 2026): the archive files of the same tool and account whose
 *     event window covers the same hour. The hour counts only when exactly ONE project is left (`uniqueProject`); two or more is
 *     ambiguous and stays "(no project reported)". Never a guess.
 *  5. Else the empty project.
 *
 * The rules only choose the label of a request. They never add or drop a request, so the totals stay equal to the ledger.
 */

/** Claude Code names a project folder after the working folder, with every character that is not a letter or digit written as `-`. */
const enc = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/gu, "-");

/**
 * The lower-case `org/repo` of a Claude `project_key` (for example `-srv-repositories--worktrees-Acme-task-9-Widget`), or undefined.
 * The encoding is lossy: `-` stands for `/`, `.` and `-`, so a key alone cannot name a repository (`acme-task-9-my-repo` could be repo
 * `repo` after task `9-my`, or repo `my-repo` after task `9`). So the key is read ONLY against labels already reported (`known`), and
 * only as a full match, never a guess:
 *  - `.../repositories/.worktrees/<org>/<task>/<repo>`: the tail starts with the encoded org, ends with the encoded repo, and has a task in between;
 *  - `.../repositories/<org>/<repo>`: the tail IS the encoded org, `-`, the encoded repo (no prefix: a longer tail is another name or a deeper folder).
 * When no known label matches, or two different labels match, the answer is undefined (the request stays "no project reported").
 */
export function decodeClaudeProjectKey(projectKey: string, known: Iterable<string> = []): string | undefined {
  const key = projectKey.toLowerCase();
  let layout: "worktree" | "plain";
  let tail: string;
  const wt = /--worktrees-(.+)$/u.exec(key);
  if (wt) {
    layout = "worktree";
    tail = wt[1]!;
  } else {
    const plain = /-repositories-([^-].*)$/u.exec(key);
    if (!plain) return undefined;
    layout = "plain";
    tail = plain[1]!;
  }
  const hits = new Set<string>();
  for (const label of known) {
    const slash = label.indexOf("/");
    if (slash <= 0) continue;
    const org = enc(label.slice(0, slash));
    const repo = enc(label.slice(slash + 1));
    const hit = layout === "worktree"
      ? tail.startsWith(`${org}-`) && tail.endsWith(`-${repo}`) && tail.length > org.length + repo.length + 2
      : tail === `${org}-${repo}`;
    if (hit) hits.add(label);
  }
  return hits.size === 1 ? validProjectLabel([...hits][0]) : undefined;
}

/** The only label when every key decodes to the same one, else undefined (nothing decoded, or two or more projects). */
export function uniqueProject(keys: Iterable<string>, known: Iterable<string> = []): string | undefined {
  const knownList = [...known];
  let only: string | undefined;
  for (const k of keys) {
    const label = decodeClaudeProjectKey(k, knownList);
    if (label === undefined) return undefined;
    if (only === undefined) only = label;
    else if (only !== label) return undefined;
  }
  return only;
}

/** The tools whose archive `project_key` is the encoded working folder. Codex, kimi and pi have none. */
export const ARCHIVE_PROJECT_TOOLS: readonly string[] = ["claude"];
