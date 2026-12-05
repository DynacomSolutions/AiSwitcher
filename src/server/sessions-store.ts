import { ACTIVE_WINDOW_MS } from "../cli/sessions/shared.ts";
import type { SessionTool, SessionTreeEnvelope, ToolTreeDto, TreeNodeDto } from "../cli/sessions/types.ts";
import { isGatewayOnlyConsole } from "./pools-usage.ts";
import { ARCHIVE_LIST_DEADLINE_MS, ARCHIVE_TRANSCRIPT_DEADLINE_MS, archiveMissing, archiveOf, withDeadline, type TranscriptRoutesDeps } from "./transcripts/routes.ts";
import { ArchiveReadError, type ArchiveSessionDto, type TranscriptArchive } from "./transcripts/archive.ts";
import { HttpError } from "./types.ts";

/**
 * The Sessions routes of a cluster console (owner decision, 3 Dec 2026). A pod has no transcript files of its own: agent pods
 * write them on their own nodes. So there the routes read the transcript archive (Postgres index plus object store, filled by
 * the `ais-transcript-ship` DaemonSet) and never scan a folder. A host install keeps the file readers.
 *
 * The switch is the one that already marks a gateway-only console (`isGatewayOnlyConsole`: `KUBERNETES_SERVICE_HOST` set, or
 * `AIS_USAGE_COLLECTOR_MODE=gateway`). Every read has a deadline of a few seconds. A store with no data is an honest
 * "not available" answer with the reason, never a 500 and never a long wait.
 */

export type SessionsSource = "store" | "files";

/** Where this console reads sessions from. */
export function sessionsSourceOf(env: NodeJS.ProcessEnv = process.env): SessionsSource {
  return isGatewayOnlyConsole(env) ? "store" : "files";
}

/** The reason the store has no sessions, from the nodes that reported. Null when at least one node reported. */
function noDataReason(nodes: number): string | null {
  return nodes === 0 ? "no transcript shipper has reported yet (the shipper is the ais-transcript-ship DaemonSet, one pod per agent node)" : null;
}

/** The newest 1000 sessions of the window: the console never lists the whole archive. */
export const STORE_TREE_LIMIT = 1000;

const shortProject = (projectKey: string, sessionId: string): string => {
  const tail = projectKey === "_" ? "" : (projectKey.split("-").filter(Boolean).at(-1) ?? "");
  return (tail || sessionId.slice(0, 8)).slice(0, 72);
};

/** One archive row as a tree node. A subagent id `<session>/<agent>` is a child of its session. */
export function nodeOfArchive(s: ArchiveSessionDto, nowMs: number): TreeNodeDto {
  const updated = s.lastEventAt ?? s.lastShippedAt ?? s.firstEventAt ?? new Date(0).toISOString();
  const started = s.firstEventAt ?? updated;
  const slash = s.sessionId.indexOf("/");
  const parent = slash > 0 ? s.sessionId.slice(0, slash) : undefined;
  return {
    id: s.sessionId,
    ...(parent ? { parentId: parent } : {}),
    tool: s.tool as SessionTool,
    identity: s.identity,
    title: parent ? `agent ${s.sessionId.slice(slash + 1).slice(0, 24)}` : shortProject(s.projectKey, s.sessionId),
    cwd: null,
    startedAt: started,
    updatedAt: updated,
    inProgress: nowMs - Date.parse(updated) < 60_000,
    depth: parent ? 1 : 0,
    ...(parent ? { agentName: s.sessionId.slice(slash + 1) } : {}),
  };
}

export interface StoreTreeQuery {
  tool?: string;
  identity?: string;
  days: number;
  active: boolean;
  strict?: boolean;
}

const lastLogged = new Map<string, number>();
/** One log line per failure kind and minute. No value, path, identity or key goes in it: the kind and the HTTP status only. */
export function logStoreFailure(kind: string, status: number | undefined, now = Date.now()): boolean {
  const last = lastLogged.get(kind);
  if (last !== undefined && now - last < 60_000) return false;
  lastLogged.set(kind, now);
  console.warn(`sessions store: archive read failed (${kind}${status ? `, ${status}` : ""})`);
  return true;
}
/** Test seam: forget the rate limit. */
export const resetStoreFailureLog = (): void => lastLogged.clear();

const unavailableTree = (q: StoreTreeQuery, reason: string): SessionTreeEnvelope => ({ tools: [], generatedAt: new Date().toISOString(), days: q.days, source: "store", available: false, reason });

/** The session tree from the archive index. Bounded: one indexed read, a deadline, at most `STORE_TREE_LIMIT` sessions. */
export async function storeTree(deps: TranscriptRoutesDeps, q: StoreTreeQuery): Promise<SessionTreeEnvelope> {
  const archive = archiveOf(deps);
  if (!archive) {
    const reason = `the transcript archive is not configured (set ${archiveMissing(deps).join(", ")})`;
    if (q.strict) throw new HttpError(503, reason);
    return unavailableTree(q, reason);
  }
  const now = Date.now();
  const sinceMs = now - (q.active ? ACTIVE_WINDOW_MS : q.days * 86_400_000);
  let read: Awaited<ReturnType<TranscriptArchive["sessions"]>>;
  try {
    read = await withDeadline(() => archive.sessions({ ...(q.tool ? { tool: q.tool } : {}), ...(q.identity ? { identity: q.identity } : {}), sinceMs, limit: STORE_TREE_LIMIT }), deps.deadlineMs ?? ARCHIVE_LIST_DEADLINE_MS, "the transcript archive");
  } catch (err) {
    logStoreFailure(err instanceof HttpError ? "deadline" : err instanceof Error ? err.name : "unknown", err instanceof HttpError ? err.status : undefined);
    if (q.strict) throw new HttpError(503, "the transcript archive could not be read");
    return unavailableTree(q, err instanceof HttpError ? err.message : "the transcript archive could not be read");
  }
  const slices = new Map<string, ToolTreeDto>();
  for (const s of read.sessions) {
    const key = `${s.tool}\u0000${s.identity}`;
    let slice = slices.get(key);
    if (!slice) slices.set(key, (slice = { tool: s.tool as SessionTool, identity: s.identity, nodes: [] }));
    slice.nodes.push(nodeOfArchive(s, now));
  }
  const tools = [...slices.values()].sort((a, b) => a.tool.localeCompare(b.tool) || a.identity.localeCompare(b.identity));
  const reason = noDataReason(read.nodes.length);
  return {
    tools,
    generatedAt: new Date(now).toISOString(),
    days: q.days,
    source: "store",
    available: reason === null,
    ...(reason ? { reason } : {}),
    ...(read.sessions.length >= STORE_TREE_LIMIT ? { truncated: true } : {}),
  };
}

/**
 * One session's transcript from the archive, by tool, identity and session id (the deep link `/sessions/<tool:identity:id>`
 * names no node). Claude and Codex are normalised like the file reader. Other tools have no normaliser here: they are a 404
 * with the reason, and the archive viewer shows their raw lines.
 */
export async function storeTranscript(deps: TranscriptRoutesDeps, ref: { tool: string; identity: string; id: string; tail: number }): Promise<{ transcript: unknown; cached: false; source: "store" }> {
  const archive = archiveOf(deps);
  if (!archive) throw new HttpError(503, `the transcript archive is not configured (set ${archiveMissing(deps).join(", ")})`);
  let out: Awaited<ReturnType<TranscriptArchive["transcriptByRef"]>>;
  try {
    out = await withDeadline((signal) => archive.transcriptByRef({ tool: ref.tool, identity: ref.identity, sessionId: ref.id, tail: ref.tail }, { signal }), deps.deadlineMs ?? ARCHIVE_TRANSCRIPT_DEADLINE_MS, "the transcript archive");
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, err instanceof ArchiveReadError ? err.message : "the transcript archive could not be read");
  }
  if (!out) throw new HttpError(404, "session not found in the transcript archive");
  if (!("turns" in out.transcript)) throw new HttpError(404, `the archive holds raw lines for ${ref.tool}; open it from the archive list`);
  return { transcript: out.transcript, cached: false, source: "store" };
}

/** The HTTP status of a failed host scan. A name that no registry holds is a missing session (404), never a 400 or a 500. */
export function scanFailureStatus(status: number | undefined, message: string | undefined): number {
  return /^No identity named /.test(message ?? "") ? 404 : (status ?? 500);
}
