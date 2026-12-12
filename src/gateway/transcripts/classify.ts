import { lstat, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { claudeRefsFromPath } from "../../cli/sessions/claude-indexer.ts";

/**
 * Which files under the agent identity root are transcripts, and whose. Layout of the root (one folder for each tool, one
 * for each identity under it):
 *
 *   claude/<identity>/projects/<project-key>/<session>.jsonl            (and subagents/<any depth>/agent-<id>.jsonl)
 *   claude/<identity>.projects/<project-key>/<session>.jsonl            (projects kept beside the identity folder)
 *   codex/<identity>/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl      (and archived_sessions/)
 *   pi/<identity>/sessions/<bucket>/<time>_<id>.jsonl
 *   grok/<identity>/sessions/<bucket>/<id>/chat_history.jsonl
 *   kimi/<identity>/sessions/<session path>/agents/<agent>/wire.jsonl
 *   gemini/<identity>/sessions/<bucket>/<session>.jsonl
 *   gemini/<identity>/agy-state/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *   gemini/<identity>/agy-state/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 *
 * Tools that keep sessions in a database (zai, ali, opencode) have no transcript file and ship nothing.
 */

export interface TranscriptRef {
  tool: string;
  identity: string;
  /** The tool's own grouping of sessions (Claude project key, pi and grok bucket). `_` where the tool has none. */
  projectKey: string;
  /** The session id. A Claude subagent is `<session>/<agentId>`, a Kimi subagent `<session>/<agentDir>`. */
  sessionId: string;
}

export interface TranscriptFile extends TranscriptRef {
  /** Absolute path. */
  path: string;
  /** Path under the root, with `/`. */
  relPath: string;
  size: number;
  mtimeMs: number;
  /** Device and inode at listing time. The shipper opens the file again and requires the same pair (no swap). */
  dev: bigint;
  ino: bigint;
}

const NO_PROJECT = "_";
const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const stem = (name: string): string => (name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name);

/** A Claude project folder followed by a session or subagent file. Return the original folder key. */
export function claudeProjectFolder(parts: readonly string[]): string | undefined {
  const [key, session, group] = parts;
  const file = parts.at(-1);
  if (!key || !session || !file?.endsWith(".jsonl") || parts.some((part) => !part || part.startsWith("."))) return undefined;
  if (parts.length === 2 || (parts.length >= 4 && group === "subagents" && file.startsWith("agent-"))) return key;
  return undefined;
}

/** Classify a path relative to the supplied root. The root's location does not affect the result. */
export function classifyTranscript(relPath: string): TranscriptRef | undefined {
  const seg = relPath.split("/");
  if (seg.length < 3 || seg.some((s) => s === "") || /[\x00-\x1f\x7f]/.test(relPath)) return undefined;
  const file = seg[seg.length - 1]!;
  if (!file.endsWith(".jsonl")) return undefined;
  const tool = seg[0]!;
  let identity = seg[1]!;
  const rest = seg.slice(2);
  // Antigravity/Gemini stores transcripts under `.system_generated/logs/transcript.jsonl`.
  if (tool === "gemini" && rest[0] === "agy-state" && file === "transcript.jsonl") {
    if (identity.startsWith(".")) return undefined;
    let convId: string | undefined;
    if (rest.length === 6 && rest[1] === "brain" && rest[3] === ".system_generated" && rest[4] === "logs") {
      convId = rest[2];
    } else if (
      rest.length === 7 &&
      rest[1] === "antigravity-cli" &&
      rest[2] === "brain" &&
      rest[4] === ".system_generated" &&
      rest[5] === "logs"
    ) {
      convId = rest[3];
    }
    if (!convId || convId.startsWith(".")) return undefined;
    return { tool, identity, projectKey: NO_PROJECT, sessionId: convId };
  }
  if (seg.some((s) => s.startsWith("."))) return undefined;
  if (tool === "claude") {
    let tail: string[];
    if (identity.endsWith(".projects") && identity.length > ".projects".length) {
      identity = identity.slice(0, -".projects".length);
      tail = rest;
    } else if (rest[0] === "projects") {
      tail = rest.slice(1);
    } else return undefined;
    const projectKey = claudeProjectFolder(tail);
    if (!projectKey) return undefined;
    return { tool, identity, projectKey, sessionId: claudeRefsFromPath(tail.slice(1).join("/")).sessionRef };
  }
  if (tool === "codex") {
    if ((rest[0] !== "sessions" && rest[0] !== "archived_sessions") || !file.startsWith("rollout-")) return undefined;
    return { tool, identity, projectKey: NO_PROJECT, sessionId: UUID_TAIL.exec(file)?.[1] ?? stem(file) };
  }
  if (tool === "pi") {
    if (rest[0] !== "sessions" || rest.length !== 3) return undefined;
    const s = stem(file);
    const at = s.indexOf("_");
    return { tool, identity, projectKey: rest[1]!, sessionId: at >= 0 ? s.slice(at + 1) : s };
  }
  if (tool === "grok") {
    if (rest[0] !== "sessions" || rest.length !== 4 || file !== "chat_history.jsonl") return undefined;
    return { tool, identity, projectKey: rest[1]!, sessionId: rest[2]! };
  }
  if (tool === "kimi") {
    if (rest[0] !== "sessions" || file !== "wire.jsonl") return undefined;
    const agents = rest.lastIndexOf("agents");
    if (agents < 2 || rest.length !== agents + 3) return undefined;
    const session = rest.slice(1, agents).join("~");
    const agent = rest[agents + 1]!;
    return { tool, identity, projectKey: NO_PROJECT, sessionId: agent === "main" ? session : `${session}/${agent}` };
  }
  if (tool === "gemini" || tool === "subq") {
    if (rest[0] !== "sessions" || rest.length !== 3) return undefined;
    return { tool, identity, projectKey: rest[1]!, sessionId: stem(file) };
  }
  return undefined;
}

/** One safe object key segment: letters, digits, `.`, `_` and `-` stay; every other byte becomes `%XX`. */
export function keySegment(value: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(value)) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9._-]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (out === "") return "%00";
  if (out === "." || out === "..") return out.replace(/\./g, "%2E");
  return out;
}

/**
 * The key of one part. Generation 0 is `tool/identity/project-key/session-id/<offset>-<end>.<nonce>.jsonl.gz.age`. A later
 * generation (after a rewrite) sits under `g<n>/`. The nonce is random for each write attempt: age encryption is not
 * deterministic, and Bun's S3 client cannot send a conditional put, so a unique key is what keeps a write from ever
 * replacing an object. A crash between the object and the index row leaves an unreferenced object, which is harmless.
 */
export function partObjectKey(ref: TranscriptRef, generation: number, start: number, end: number, nonce: string): string {
  const base = [ref.tool, ref.identity, ref.projectKey, ref.sessionId].map(keySegment).join("/");
  return `${base}/${generation > 0 ? `g${generation}/` : ""}${start}-${end}.${keySegment(nonce)}.jsonl.gz.age`;
}

/** Folders of an identity worth walking, by tool. Everything else (auth, caches, plugins) is skipped before any stat. */
const WALK_DIRS: Record<string, readonly string[]> = {
  claude: ["projects"],
  codex: ["sessions", "archived_sessions"],
  pi: ["sessions"],
  grok: ["sessions"],
  kimi: ["sessions"],
  gemini: ["sessions"],
  subq: ["sessions"],
};

async function subdirs(path: string): Promise<string[]> {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
  } catch {
    return [];
  }
}

async function* walkFiles(dir: string, rel: string): AsyncGenerator<{ path: string; rel: string }> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    // Symlinks are never followed: a loop or a link out of the root would ship foreign files.
    if (e.isDirectory()) yield* walkFiles(join(dir, e.name), `${rel}/${e.name}`);
    else if (e.isFile() && e.name.endsWith(".jsonl")) yield { path: join(dir, e.name), rel: `${rel}/${e.name}` };
  }
}

const underRoot = (real: string, realRoot: string): boolean =>
  real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);

/**
 * Walks Antigravity/Gemini brain transcripts under `gemini/<identity>/agy-state`.
 * `agy-state/brain` may be a symlink to `agy-state/antigravity-cli/brain` inside the root; we resolve via `realpath`,
 * enforce containment within `realRoot`, and deduplicate by resolved brain directory so each file is yielded once.
 */
async function* walkGeminiAgyBrain(root: string, realRoot: string, identity: string): AsyncGenerator<{ path: string; rel: string }> {
  const seenBrains = new Set<string>();
  const candidates = [
    `gemini/${identity}/agy-state/brain`,
    `gemini/${identity}/agy-state/antigravity-cli/brain`,
  ];
  for (const brainRel of candidates) {
    const brainPath = join(root, brainRel);
    const realBrain = await realpath(brainPath).catch(() => undefined);
    if (!realBrain || !underRoot(realBrain, realRoot) || seenBrains.has(realBrain)) continue;
    seenBrains.add(realBrain);
    let convs;
    try {
      convs = await readdir(brainPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const c of convs) {
      if (!c.isDirectory() || c.name.startsWith(".")) continue;
      const sysDir = join(brainPath, c.name, ".system_generated");
      const logsDir = join(sysDir, "logs");
      const filePath = join(logsDir, "transcript.jsonl");
      try {
        const [sysSt, logsSt] = await Promise.all([lstat(sysDir), lstat(logsDir)]);
        if (!sysSt.isDirectory() || !logsSt.isDirectory()) continue;
      } catch {
        continue;
      }
      yield { path: filePath, rel: `${brainRel}/${c.name}/.system_generated/logs/transcript.jsonl` };
    }
  }
}

/**
 * Every transcript file under the root, with its size and modification time. Opens nothing for writing. A file that
 * vanishes between the listing and the stat is skipped.
 */
export async function* walkTranscripts(root: string): AsyncGenerator<TranscriptFile> {
  const realRoot = await realpath(root).catch(() => root);
  for (const tool of await subdirs(root)) {
    const want = WALK_DIRS[tool];
    if (!want) continue;
    for (const entry of await subdirs(join(root, tool))) {
      const starts: string[] =
        tool === "claude" && entry.endsWith(".projects")
          ? [`${tool}/${entry}`]
          : (await subdirs(join(root, tool, entry))).filter((d) => want.includes(d)).map((d) => `${tool}/${entry}/${d}`);
      for (const rel of starts) {
        for await (const f of walkFiles(join(root, rel), rel)) {
          const ref = classifyTranscript(f.rel);
          if (!ref) continue;
          let st;
          try {
            // lstat: a symlink is never a transcript, whatever it points at.
            st = await lstat(f.path, { bigint: true });
          } catch {
            continue;
          }
          if (!st.isFile()) continue;
          yield { ...ref, path: f.path, relPath: f.rel, size: Number(st.size), mtimeMs: Number(st.mtimeMs), dev: st.dev, ino: st.ino };
        }
      }
      if (tool === "gemini") {
        for await (const f of walkGeminiAgyBrain(root, realRoot, entry)) {
          const ref = classifyTranscript(f.rel);
          if (!ref) continue;
          let st;
          try {
            st = await lstat(f.path, { bigint: true });
          } catch {
            continue;
          }
          if (!st.isFile()) continue;
          yield { ...ref, path: f.path, relPath: f.rel, size: Number(st.size), mtimeMs: Number(st.mtimeMs), dev: st.dev, ino: st.ino };
        }
      }
    }
  }
}
