import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { loadAll, TOOL_CONFIGS } from "../cli/identities/resolve-tool.ts";
import { claudeTranscriptFromLines } from "../cli/sessions/claude.ts";
import type { TranscriptDto } from "../cli/sessions/types.ts";
import { expandPath } from "../identities/match.ts";
import type { Identity } from "../identities/types.ts";

/**
 * Transcripts of agent sessions that run in other pods or on other nodes.
 *
 * The console pod reads its own identity folders for transcripts. An agent pod writes its transcripts on ITS node, so the
 * console cannot see them unless an operator mounts that tree read-only. `AIS_AGENT_TRANSCRIPT_ROOTS` lists such mounts
 * (colon-separated absolute paths). Each root holds the agent identity tree, the same layout as the node folder
 * `identities/claude/...`:
 *   `<root>/claude/<identity>/projects/<project-key>/<session id>.jsonl`   (a whole config folder), or
 *   `<root>/claude/<identity>.projects/<project-key>/<session id>.jsonl`   (a projects folder kept apart from its config folder).
 * No new store: the files are only read, never written, and never copied.
 *
 * Only Claude Code transcripts are read this way. The gateway session key of a Claude session is the id of its file.
 */
export const TRANSCRIPT_ROOTS_ENV = "AIS_AGENT_TRANSCRIPT_ROOTS";

/** The mounted roots from the environment: absolute paths only, no duplicates. */
export function transcriptRoots(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = [];
  for (const part of (env[TRANSCRIPT_ROOTS_ENV] ?? "").split(":")) {
    const p = part.trim();
    if (p === "" || !isAbsolute(p) || out.includes(p)) continue;
    out.push(p);
  }
  return out;
}

async function subdirs(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Every `<projects dir>` a root offers for Claude Code. */
async function projectsDirsOfRoot(root: string): Promise<string[]> {
  const claude = join(root, "claude");
  const out: string[] = [];
  for (const name of await subdirs(claude)) {
    if (name.endsWith(".projects")) out.push(join(claude, name));
    else out.push(join(claude, name, "projects"));
  }
  return out;
}

export interface TranscriptIndex {
  /** Session id to transcript file. */
  files: Map<string, string>;
  /** The number of roots that were read (the mounted ones, not counting the console's own homes). */
  roots: number;
}

export interface TranscriptIndexDeps {
  roots?: string[];
  /** The `projects` folders of the console's own identity folders. Read in addition to the roots. */
  ownProjectsDirs?: () => Promise<string[]>;
}

/** Reads the folder names once: session id to transcript file, over the mounted roots and the console's own homes. */
export async function buildTranscriptIndex(deps: TranscriptIndexDeps = {}): Promise<TranscriptIndex> {
  const roots = deps.roots ?? transcriptRoots();
  const dirs = new Set<string>(await (deps.ownProjectsDirs?.() ?? Promise.resolve([])).catch(() => []));
  for (const root of roots) for (const d of await projectsDirsOfRoot(root)) dirs.add(d);
  const files = new Map<string, string>();
  for (const projects of dirs) {
    for (const key of await subdirs(projects)) {
      let names: string[];
      try {
        names = await readdir(join(projects, key));
      } catch {
        continue;
      }
      for (const n of names) {
        if (!n.endsWith(".jsonl")) continue;
        const id = n.slice(0, -".jsonl".length);
        // The first copy wins; a newer one in a later folder never replaces it, so one id has one answer.
        if (!files.has(id)) files.set(id, join(projects, key, n));
      }
    }
  }
  return { files, roots: roots.length };
}

const INDEX_CACHE_MS = 10_000;

/** A shared, short-lived index: the Sessions list and the transcript read use one directory walk inside the cache time. */
export function createTranscriptIndexSource(deps: TranscriptIndexDeps & { now?: () => number } = {}): () => Promise<TranscriptIndex> {
  const now = deps.now ?? Date.now;
  let cache: { at: number; value: Promise<TranscriptIndex> } | undefined;
  return () => {
    const t = now();
    if (!cache || t - cache.at > INDEX_CACHE_MS) cache = { at: t, value: buildTranscriptIndex(deps) };
    return cache.value;
  };
}

export type TranscriptStatus =
  | { status: "available" }
  /** A transcript exists for Claude Code only; other providers' sessions on other nodes are listed without one. */
  | { status: "unsupported"; note: string }
  | { status: "not-mounted"; note: string };

/**
 * What a session row says about its transcript. Never empty: a session with no readable transcript names the reason.
 * The gateway ledger does not record the node of the agent pod, so the note names the cause, not a node.
 */
export function transcriptStatusFor(provider: string, sessionId: string, index: TranscriptIndex | undefined, rootsConfigured: boolean): TranscriptStatus {
  if (provider !== "claude") {
    return { status: "unsupported", note: `Transcripts of ${provider || "this provider"} sessions that run on other nodes cannot be read here.` };
  }
  if (index?.files.has(sessionId)) return { status: "available" };
  if (!rootsConfigured) {
    return { status: "not-mounted", note: `Transcript is on the node of the agent pod and is not mounted here. Mount that node's identities folder read-only and set ${TRANSCRIPT_ROOTS_ENV}.` };
  }
  return { status: "not-mounted", note: "Transcript is not under the mounted roots here. It is on another node of the agent pod, or it was removed." };
}

/** Reads one Claude transcript found by session id in the index. Undefined when no root or home holds it. */
export async function readIndexedTranscript(index: TranscriptIndex, identity: string, id: string, tail: number): Promise<TranscriptDto | undefined> {
  const file = index.files.get(id);
  if (!file) return undefined;
  const who = { name: identity } as Identity;
  return claudeTranscriptFromLines(who, id, file, async () => {
    try {
      return (await stat(file)).mtimeMs;
    } catch {
      return undefined;
    }
  }, { tail });
}

/** The `projects` folders of the console's own Claude identity folders (retired identities too: their history stays readable). */
export async function ownClaudeProjectsDirs(): Promise<string[]> {
  const loaded = await loadAll([TOOL_CONFIGS.claude]);
  return loaded.flatMap((l) => l.file.identities.map((i) => join(expandPath(i.configDir), "projects")));
}
