import { projectFromCwd } from "../cli/sessions/indexer-shared.ts";
import { validProjectLabel } from "../shared/project-label.ts";

/**
 * The project of a request from the transcript archive (`ais_transcript_file`), the stored data that does not depend on the session
 * enrichment loop. One clear merge rule, used by the pod rollup and by the memory store alike:
 *
 *  1. `X-AIS-Project` on the request (the ledger `project` column) wins.
 *  2. Else the session record (`ais_session_file` cwd or project), joined by (provider, session_key).
 *  3. Else the archive file of the same session: (tool = provider, session_id = session_key), newest generation. Its `project_key`
 *     may be a direct `org/repo` label, a raw or percent-encoded working folder (for example Grok), or an encoded working folder
 *     (for example Claude or Pi).
 *  4. Else, for a request with NO session id (every request before 22 Nov 2026): the archive files of the same tool and account whose
 *     event window covers the same hour. The hour counts only when exactly ONE project is left (`uniqueProject`); two or more is
 *     ambiguous and stays "(no project reported)". Never a guess.
 *  5. Else the empty project.
 *
 * The rules only choose the label of a request. They never add or drop a request, so the totals stay equal to the ledger.
 */

/** Claude Code names a project folder after the working folder, with every character that is not a letter or digit written as `-`. */
const enc = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/gu, "-");

const BASE_WORKTREE = /^([a-z0-9][a-z0-9._-]*)--base-([a-z0-9][a-z0-9._-]*)$/u;
const T3_WORKTREE = /^([a-z0-9_]+)-t3-[a-z0-9]-[0-9a-f]{8,}-([a-z0-9][a-z0-9._-]*)$/u;
const SIMPLE_WORKTREE = /^([a-z0-9_]+)-([a-z0-9_]+)-([a-z0-9_]+)$/u;
const SIMPLE_PLAIN = /^([a-z0-9_]+)-([a-z0-9_]+)$/u;

/**
 * Decodes an archive `project_key` to a lower-case `org/repo` label, or undefined.
 *
 * Handles:
 *  - Direct `org/repo` labels.
 *  - Raw or percent-encoded filesystem paths (lossless; does not require `known`), via `projectFromCwd`
 *    (`.worktrees/<org>/<task>/<repo>`, `repositories/<org>/<repo>`, and standard workspace folders).
 *  - Lossy `-`-encoded paths (Claude `-srv-...`, Pi `--srv-...--`):
 *    1. Matches full segments against `known` labels first (returns undefined when two known labels collide).
 *    2. When no known label matches, falls back to unambiguous structural forms so repos missing from `known`
 *       are still attributed: `.base` worktrees (`<org>--base-<repo>`), T3 worktrees (`<org>-t3-<c>-<hex>-<repo>`),
 *       simple 3-token worktrees (`<org>-<task>-<repo>`), simple 2-token plain paths (`<org>-<repo>`), and
 *       unique known-org prefixes on plain paths (`<known-org>-<repo>`). Ambiguous keys stay undefined.
 */
export function decodeProjectKey(projectKey: string, known: Iterable<string> = []): string | undefined {
  const trimmed = projectKey.trim();
  if (trimmed === "" || trimmed === "_") return undefined;

  // 1. Direct `org/repo` label (no leading `/` or `-`, not percent-encoded).
  if (!trimmed.startsWith("/") && !trimmed.startsWith("-") && !trimmed.includes("%")) {
    const direct = validProjectLabel(trimmed);
    if (direct) return direct;
  }

  // 2. Raw or percent-encoded filesystem path (e.g. Grok `%2Fsrv%2Frepositories%2F...`).
  if (trimmed.includes("/") || /%2f/iu.test(trimmed)) {
    let decoded = trimmed;
    if (trimmed.includes("%")) {
      try {
        decoded = decodeURIComponent(trimmed);
      } catch {
        decoded = trimmed;
      }
    }
    if (decoded.includes("/")) {
      const fromPath = projectFromCwd(decoded);
      return fromPath ? validProjectLabel(fromPath) : undefined;
    }
  }

  // 3. Lossy `-`-encoded path (Claude `-srv-...`, Pi `--srv-...--`).
  let key = trimmed.toLowerCase();
  if (key.startsWith("--") && key.endsWith("--") && key.length > 4) {
    key = `-${key.slice(2, -2)}`;
  }

  let layout: "worktree" | "plain";
  let tail: string;
  const wt = /--worktrees-(.+)$/u.exec(key);
  if (wt) {
    layout = "worktree";
    tail = wt[1]!;
  } else {
    const plain = /-(?:repositories|workspaces?|projects|repos|git|code)-([^-].*)$/u.exec(key);
    if (!plain) return undefined;
    layout = "plain";
    tail = plain[1]!;
  }

  const knownList = [...known];
  const hits = new Set<string>();
  for (const label of knownList) {
    const slash = label.indexOf("/");
    if (slash <= 0) continue;
    const org = enc(label.slice(0, slash));
    const repo = enc(label.slice(slash + 1));
    const hit = layout === "worktree"
      ? tail.startsWith(`${org}-`) && tail.endsWith(`-${repo}`) && tail.length > org.length + repo.length + 2
      : tail === `${org}-${repo}`;
    if (hit) hits.add(label);
  }
  if (hits.size === 1) return validProjectLabel([...hits][0]);
  if (hits.size > 1) return undefined;

  // Unambiguous fallbacks when the repo is not yet in `known`.
  if (layout === "worktree") {
    const base = BASE_WORKTREE.exec(tail);
    if (base) return validProjectLabel(`${base[1]}/${base[2]}`);
    const t3 = T3_WORKTREE.exec(tail);
    if (t3) return validProjectLabel(`${t3[1]}/${t3[2]}`);
    const simple = SIMPLE_WORKTREE.exec(tail);
    if (simple) return validProjectLabel(`${simple[1]}/${simple[3]}`);
    return undefined;
  }

  // Plain layout: check unique known-org prefix first, then unambiguous 2-token `<org>-<repo>`.
  const knownOrgs = new Set<string>();
  for (const label of knownList) {
    const slash = label.indexOf("/");
    if (slash > 0) knownOrgs.add(label.slice(0, slash).toLowerCase());
  }
  if (knownOrgs.size > 0) {
    const orgHits = new Set<string>();
    for (const org of knownOrgs) {
      const prefix = `${enc(org)}-`;
      if (tail.startsWith(prefix) && tail.length > prefix.length) {
        const rest = tail.slice(prefix.length);
        const candidate = validProjectLabel(`${org}/${rest}`);
        if (candidate) orgHits.add(candidate);
      }
    }
    if (orgHits.size === 1) return [...orgHits][0];
    if (orgHits.size > 1) return undefined;
  }

  const pair = SIMPLE_PLAIN.exec(tail);
  if (pair) return validProjectLabel(`${pair[1]}/${pair[2]}`);
  return undefined;
}

/** Alias kept for existing callers and tests. */
export const decodeClaudeProjectKey = decodeProjectKey;

/** The only label when every key decodes to the same one, else undefined (nothing decoded, or two or more projects). */
export function uniqueProject(keys: Iterable<string>, known: Iterable<string> = []): string | undefined {
  const knownList = [...known];
  let only: string | undefined;
  for (const k of keys) {
    const label = decodeProjectKey(k, knownList);
    if (label === undefined) return undefined;
    if (only === undefined) only = label;
    else if (only !== label) return undefined;
  }
  return only;
}

/** All providers whose transcript archive `project_key` (when not `_`) can carry a folder or project label. */
export const ARCHIVE_PROJECT_TOOLS: readonly string[] = [
  "claude",
  "codex",
  "gemini",
  "kimi",
  "grok",
  "zai",
  "opencode",
  "subq",
  "pi",
];
