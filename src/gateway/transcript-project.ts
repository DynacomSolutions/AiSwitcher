import { validProjectLabel } from "../shared/project-label.ts";

/**
 * The project of a request from the transcript archive (`ais_transcript_file`), the stored data that does not depend on the session
 * enrichment loop. One clear merge rule, used by the pod rollup and by the memory store alike:
 *
 *  1. `X-AIS-Project` on the request (the ledger `project` column) wins.
 *  2. Else the session record (`ais_session_file` cwd or project), joined by (provider, session_key).
 *  3. Else the archive file of the same session: (tool = provider, session_id = session_key), newest generation. Its `project_key`
 *     is the encoded working folder of a Claude session (see `decodeClaudeProjectKey`).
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
 * The encoding is lossy: `-` stands for `/`, `.` and `-`. So a label already known from a reported request (`known`) is matched first, longest
 * repository first. Without a known match only the two folder layouts of this project are read, and only when they are not ambiguous:
 *  - `.../repositories/.worktrees/<org>/<task>/<repo>`: org is the first segment, repo the last (needs three segments);
 *  - `.../repositories/<org>/<repo>`: exactly two segments.
 * A working folder deeper than the repository root cannot be told apart from a repository name with a hyphen, so it stays unattributed.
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
  let best: string | undefined;
  let bestLength = -1;
  for (const label of known) {
    const slash = label.indexOf("/");
    if (slash <= 0) continue;
    const org = enc(label.slice(0, slash));
    const repo = enc(label.slice(slash + 1));
    const hit = layout === "worktree"
      ? tail.startsWith(`${org}-`) && tail.length > org.length + repo.length + 2 && tail.endsWith(`-${repo}`)
      : tail === `${org}-${repo}` || tail.startsWith(`${org}-${repo}-`);
    if (hit && repo.length > bestLength) {
      best = label;
      bestLength = repo.length;
    }
  }
  if (best !== undefined) return validProjectLabel(best);
  const parts = tail.split("-").filter((p) => p !== "");
  if (layout === "worktree") return parts.length >= 3 ? validProjectLabel(`${parts[0]}/${parts[parts.length - 1]}`) : undefined;
  return parts.length === 2 ? validProjectLabel(`${parts[0]}/${parts[1]}`) : undefined;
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
