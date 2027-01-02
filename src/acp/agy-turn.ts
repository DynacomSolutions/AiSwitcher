/**
 * How an agy (Antigravity CLI) turn ended, from the agent's own session log. The same reader as kimi-turn.ts, for agy.
 *
 * agy shows an upstream API failure as a chat message and ends the turn with `end_turn`. For a quota refusal the chat holds
 * only `⚠ You have exhausted your quota on this model.`: agy drops the reset time that the gateway sent. agy keeps the
 * provider's error text, with the gateway's reset sentence, in its session log: a SQLite file
 * `<gemini-dir>/antigravity-cli/conversations/<session id>.db` (or `antigravity-acp/`), table `steps`, an error step
 * (`step_type` 17) at the end of the turn. Measured with agy 1.5.32 against a stub gateway, 20 Dec 2026: the payload holds
 * `RESOURCE_EXHAUSTED (code 429): You've hit your rate limit (AIS gateway reserve ...). Resets at <ISO>Z.`
 *
 * T3 Code reads this file itself (its `AntigravityTurnOutcome`), but only when agy runs on the same machine as T3. In
 * cluster pods agy runs in an agent pod, so T3 cannot read it. The relay runs next to agy, so it reads the file here and
 * gives T3 the reason and the reset (relay.ts). The rules follow T3's reader: only the steps written after the prompt
 * started count, and only when the last of them is an error step.
 */
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RelayAdapter, SteerConsumptionCheck, TurnFailure, TurnOutcome } from "./relay.ts";

const SESSION_ID = /^[\w-]{1,128}$/;
const USER_STEP_TYPE = 14;
const PLANNER_STEP_TYPE = 15;
const PLANNER_DONE_STATUS = 3;
const ERROR_STEP_TYPE = 17;
const MAX_ERROR_PAYLOAD_BYTES = 16384;
/** Maximum bytes read per task log file on a single keepalive poll tick. */
const MAX_TASK_LOG_READ_BYTES = 16384;
/** How long to wait for the steps of this turn: the answer can reach the relay before the log is written. */
const WAIT_MS = 600;
const STEP_MS = 40;
const LOG_FOLDERS = ["antigravity-cli", "antigravity-acp"] as const;

// The error text forms of agy's log, as T3 Code parses them (AntigravityTurnOutcome.ts).
const API_ERROR = /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY = /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
const RETRY_DELAY = /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
/** Google's own quota sentence: `Your quota will reset after 19h55m22s.` */
const RESET_AFTER = /\breset after ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/i;
const DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const UNIT_MS: Record<string, number> = { ns: 1e-6, us: 0.001, µs: 0.001, μs: 0.001, ms: 1, s: 1e3, m: 6e4, h: 36e5 };
export const AGY_GENERIC_FAILURE = "Antigravity stopped this turn because of an error.";

/** The folders that can hold agy's `conversations/` folder: `--gemini-dir`, else `$HOME/.gemini`. */
export function agyLogRoots(args: readonly string[], env: Record<string, string | undefined> = process.env, home = homedir()): string[] {
  let dir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a.startsWith("--gemini-dir=")) dir = a.slice("--gemini-dir=".length);
    else if (a === "--gemini-dir" && i + 1 < args.length) dir = args[i + 1];
  }
  const bases = dir ? [dir] : [join(env.HOME || home, ".gemini")];
  return bases.flatMap((b) => LOG_FOLDERS.map((f) => join(b, f)));
}

/** The reset the error text names (ISO), as T3 Code reads it: `quotaResetTimeStamp`, else a delay from now. */
export function agyResetAt(text: string, nowMs: number): string | undefined {
  const stamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (stamp !== undefined && Number.isFinite(Date.parse(stamp))) return new Date(Date.parse(stamp)).toISOString();
  const delay = RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1] ?? RESET_AFTER.exec(text)?.[1];
  if (delay === undefined) return undefined;
  let ms = 0;
  for (const [, amount, unit] of delay.matchAll(DURATION_PART)) ms += Number(amount) * (UNIT_MS[unit as string] ?? 0);
  return ms > 0 ? new Date(nowMs + ms).toISOString() : undefined;
}

/** The failure an agy error step payload describes. */
export function agyFailureFromText(text: string, nowMs: number): TurnFailure {
  const api = API_ERROR.exec(text);
  const status = api ? { http: api[1] as string, message: api[2] as string, code: api[3] as string } : (() => {
    const m = STATUS_ERROR.exec(text);
    return m ? { http: m[2] as string, message: m[3] as string, code: m[1] as string } : undefined;
  })();
  const resetAt = agyResetAt(text, nowMs);
  if (!status) return { message: AGY_GENERIC_FAILURE, ...(resetAt !== undefined ? { resetAt } : {}) };
  const http = Number(status.http);
  const rateLimited = http === 429 || status.code === "RESOURCE_EXHAUSTED";
  // The log is protobuf: printable field bytes can follow the text. The gateway's limit text ends with its reset sentence.
  const message = /^[\s\S]*?\bResets at \d{4}-\d{2}-\d{2}T[\d:.]+Z\./.exec(status.message)?.[0] ?? status.message;
  return {
    message: message.trim(),
    code: status.code,
    status: http,
    retryable: rateLimited || http >= 500,
    ...(resetAt !== undefined ? { resetAt } : {}),
  };
}

interface LastStep {
  index: number;
  type: number;
  payload?: Uint8Array;
}

function withDb<T>(file: string, read: (db: Database) => T): T | undefined {
  const db = new Database(file, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 100");
    const hasSteps = db.query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== null;
    return hasSteps ? read(db) : undefined;
  } finally {
    db.close();
  }
}

const lastIndex = (db: Database): number => {
  const row = db.query("SELECT max(idx) AS idx FROM steps").get() as { idx: number | null } | null;
  return typeof row?.idx === "number" ? row.idx : -1;
};

const lastStepAfter = (index: number) => (db: Database): LastStep | undefined => {
  const row = db.query("SELECT idx, step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1")
    .get(MAX_ERROR_PAYLOAD_BYTES, index) as { idx: number; type: number; payload: Uint8Array | string | null } | null;
  if (!row || typeof row.type !== "number") return undefined;
  const payload = row.payload instanceof Uint8Array ? row.payload : typeof row.payload === "string" ? new TextEncoder().encode(row.payload) : undefined;
  return { index: row.idx, type: row.type, ...(payload ? { payload } : {}) };
};

interface SteerStepMatch {
  userIdx: number;
  plannerIdx: number;
}

const hasStatusColumn = (db: Database): boolean => {
  const cols = db.query("PRAGMA table_info(steps)").all() as Array<{ name?: string }>;
  return cols.some((c) => c.name === "status");
};

const MAX_STEER_NEEDLE_CHARS = 4096;
const MAX_STEER_NEEDLES = 8;

const matchedSteerStepsAfter = (startIndex: number, textNeedles: readonly Uint8Array[]) => (db: Database): { matches: SteerStepMatch[]; userIndices: number[] } | undefined => {
  if (!hasStatusColumn(db)) return undefined;
  const textClause = textNeedles.map(() => " AND instr(CAST(i.step_payload AS BLOB), ?) > 0").join("");
  const matches = db
    .query(
      "SELECT i.idx AS userIdx, MIN(p.idx) AS plannerIdx " +
        "FROM steps i " +
        "JOIN steps p ON p.idx > i.idx " +
        `WHERE i.idx > ? AND i.step_type = ?${textClause} ` +
        "AND p.step_type = ? AND p.status = ? " +
        "GROUP BY i.idx " +
        "ORDER BY i.idx ASC",
    )
    .all(startIndex, USER_STEP_TYPE, ...textNeedles, PLANNER_STEP_TYPE, PLANNER_DONE_STATUS) as SteerStepMatch[];
  const userRows = db
    .query(`SELECT i.idx AS userIdx FROM steps i WHERE i.idx > ? AND i.step_type = ?${textClause} ORDER BY i.idx ASC`)
    .all(startIndex, USER_STEP_TYPE, ...textNeedles) as Array<{ userIdx: number }>;
  return { matches, userIndices: userRows.map((r) => r.userIdx) };
};

export interface AgyTurnOptions {
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Where a prompt starts in the session log: the last step index before it (-1 for a new log, undefined if DB unreadable) and pre-existing task log sizes. */
interface Mark {
  index?: number;
  taskLogOffsets?: Record<string, number>;
  /** Task log files that ended mid-line (last byte != `\n`) when the prompt started; discard until next `\n` so a split secret tail cannot leak. */
  taskLogMidLine?: string[];
}

interface TaskPollState {
  offsets: Map<string, number>;
  /** Files currently inside an oversized or pre-existing partial line being discarded until the next `\n`. */
  skipUntilNewline: Set<string>;
}

/** Snapshots sizes (and mid-line status) of existing `*.log` files under `<root>/brain/<sessionId>/.system_generated/tasks/`. */
function snapshotTaskLogOffsets(roots: readonly string[], sessionId: string): { offsets: Record<string, number>; midLine: string[] } {
  const offsets: Record<string, number> = {};
  const midLine: string[] = [];
  const lastByte = Buffer.alloc(1);
  for (const root of roots) {
    const dir = join(root, "brain", sessionId, ".system_generated", "tasks");
    if (!existsSync(dir)) continue;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".log")) continue;
      const fullPath = join(dir, name);
      try {
        const size = statSync(fullPath).size;
        offsets[fullPath] = size;
        if (size > 0) {
          const fd = openSync(fullPath, "r");
          try {
            const read = readSync(fd, lastByte, 0, 1, size - 1);
            if (read === 1 && lastByte[0] !== 0x0a) midLine.push(fullPath);
          } finally {
            closeSync(fd);
          }
        }
      } catch {
        // ignore disappearing or unreadable files
      }
    }
  }
  return { offsets, midLine };
}

export function agyAdapter(roots: readonly string[], opts: AgyTurnOptions = {}): RelayAdapter {
  const waitMs = opts.waitMs ?? WAIT_MS;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Date.now());
  const taskStateByMark = new WeakMap<object, TaskPollState>();
  /** Per-session consumed `step_type = 14` indices so repeated identical steer texts never share a single proof. */
  const matchedSteerIndicesBySession = new Map<string, Set<number>>();
  const logOf = (sessionId: string): string | undefined => {
    if (!SESSION_ID.test(sessionId)) return undefined;
    for (const root of roots) {
      const file = join(root, "conversations", `${sessionId}.db`);
      if (existsSync(file)) return file;
    }
    return undefined;
  };
  return {
    nativeQuotaRefusal: true,
    promptStarting(sessionId: string): Mark | undefined {
      if (!SESSION_ID.test(sessionId)) return undefined;
      const { offsets, midLine } = snapshotTaskLogOffsets(roots, sessionId);
      const taskField = {
        ...(Object.keys(offsets).length > 0 ? { taskLogOffsets: offsets } : {}),
        ...(midLine.length > 0 ? { taskLogMidLine: midLine } : {}),
      };
      const file = logOf(sessionId);
      if (!file) return { index: -1, ...taskField };
      try {
        return { index: withDb(file, lastIndex) ?? -1, ...taskField };
      } catch {
        // DB unreadable/locked at prompt start: omit `index` so `turnOutcome` will not blame an older step on this turn,
        // while keeping `taskLogOffsets` for live task log tailing.
        return { ...taskField };
      }
    },
    async steerConsumed(
      sessionId: string,
      mark: unknown,
      textBlocks: readonly string[],
      checkOpts?: { waitMs?: number },
    ): Promise<SteerConsumptionCheck> {
      const m = mark as Mark | undefined;
      if (!m || typeof m.index !== "number") return { state: "unknown", evidence: { dbAvailable: false } };
      const enc = new TextEncoder();
      const needles = textBlocks
        .map((b) => b.trim())
        .filter((b) => b !== "")
        .slice(0, MAX_STEER_NEEDLES)
        .map((b) => enc.encode(b.slice(0, MAX_STEER_NEEDLE_CHARS)));
      let used = matchedSteerIndicesBySession.get(sessionId);
      if (!used) {
        used = new Set<number>();
        matchedSteerIndicesBySession.set(sessionId, used);
      }
      const budgetMs = checkOpts?.waitMs ?? waitMs;
      const deadline = now() + budgetMs;
      let sawReadableSteps = false;
      let lastUserStepFound = false;
      for (;;) {
        const file = logOf(sessionId);
        let res: { matches: SteerStepMatch[]; userIndices: number[] } | undefined;
        try {
          res = file ? withDb(file, matchedSteerStepsAfter(m.index, needles)) : undefined;
        } catch {
          res = undefined;
        }
        if (res !== undefined) {
          sawReadableSteps = true;
          lastUserStepFound = res.userIndices.some((idx) => !used.has(idx));
          for (const row of res.matches) {
            if (!used.has(row.userIdx)) {
              used.add(row.userIdx);
              return {
                state: "consumed",
                evidence: { dbAvailable: true, userStepIdx: row.userIdx, plannerStepIdx: row.plannerIdx },
              };
            }
          }
        }
        if (now() >= deadline) {
          return {
            state: sawReadableSteps ? "unconsumed" : "unknown",
            evidence: {
              dbAvailable: sawReadableSteps,
              ...(sawReadableSteps ? { userStepFound: lastUserStepFound } : {}),
            },
          };
        }
        await sleep(STEP_MS);
      }
    },
    async turnOutcome(sessionId: string, mark: unknown, expectFailure = false): Promise<TurnOutcome> {
      const m = mark as Mark | undefined;
      if (!m || typeof m.index !== "number") return undefined;
      const deadline = now() + waitMs;
      for (;;) {
        const file = logOf(sessionId);
        let step: LastStep | undefined;
        try {
          step = file ? withDb(file, lastStepAfter(m.index)) : undefined;
        } catch {
          step = undefined;
        }
        if (step?.type === ERROR_STEP_TYPE) return agyFailureFromText(new TextDecoder().decode(step.payload ?? new Uint8Array()), now());
        // A turn that wrote other steps ended without an error, unless the chat already showed one (wait for its step).
        if (step && !expectFailure) return undefined;
        if (now() >= deadline) return undefined;
        await sleep(STEP_MS);
      }
    },
    async pollToolOutput(sessionId: string, mark: unknown): Promise<string | undefined> {
      if (!SESSION_ID.test(sessionId) || typeof mark !== "object" || mark === null) return undefined;
      const m = mark as Mark;
      let state = taskStateByMark.get(m);
      if (!state) {
        state = {
          offsets: new Map<string, number>(Object.entries(m.taskLogOffsets ?? {})),
          skipUntilNewline: new Set<string>(m.taskLogMidLine ?? []),
        };
        taskStateByMark.set(m, state);
      }
      const { offsets, skipUntilNewline } = state;
      const chunks: Array<{ name: string; text: string }> = [];
      for (const root of roots) {
        const dir = join(root, "brain", sessionId, ".system_generated", "tasks");
        let names: string[];
        try {
          names = await readdir(dir);
        } catch {
          continue;
        }
        names.sort();
        for (const name of names) {
          if (!name.endsWith(".log")) continue;
          const fullPath = join(dir, name);
          let size: number;
          try {
            size = (await stat(fullPath)).size;
          } catch {
            continue;
          }
          const prev = offsets.get(fullPath) ?? 0;
          let start = prev;
          if (size < prev) {
            start = 0;
            skipUntilNewline.delete(fullPath);
          }
          if (size <= start) {
            offsets.set(fullPath, size);
            continue;
          }
          const toRead = Math.min(size - start, MAX_TASK_LOG_READ_BYTES);
          let text = "";
          try {
            const fh = await open(fullPath, "r");
            try {
              const buf = Buffer.alloc(toRead);
              const { bytesRead } = await fh.read(buf, 0, toRead, start);
              if (bytesRead <= 0) continue;
              let slice = buf.subarray(0, bytesRead);
              let baseOffset = start;
              if (skipUntilNewline.has(fullPath)) {
                const firstNl = slice.indexOf(0x0a);
                if (firstNl === -1) {
                  offsets.set(fullPath, start + bytesRead);
                  continue;
                }
                skipUntilNewline.delete(fullPath);
                baseOffset = start + firstNl + 1;
                slice = slice.subarray(firstNl + 1);
                if (slice.length === 0) {
                  offsets.set(fullPath, baseOffset);
                  continue;
                }
              }
              const lastNl = slice.lastIndexOf(0x0a);
              if (lastNl === -1) {
                // No newline in this read: if we hit the per-read cap, this single line exceeds MAX_TASK_LOG_READ_BYTES,
                // so discard it until the next newline (prevents splitting a secret across reads). Otherwise wait for `\n`.
                if (bytesRead === MAX_TASK_LOG_READ_BYTES) {
                  offsets.set(fullPath, start + bytesRead);
                  skipUntilNewline.add(fullPath);
                } else {
                  offsets.set(fullPath, baseOffset);
                }
                continue;
              }
              offsets.set(fullPath, baseOffset + lastNl + 1);
              text = slice.subarray(0, lastNl + 1).toString("utf8");
            } finally {
              await fh.close();
            }
          } catch {
            continue;
          }
          if (text.trim() !== "") chunks.push({ name, text });
        }
      }
      if (chunks.length === 0) return undefined;
      if (chunks.length === 1) return chunks[0]!.text;
      return chunks.map((c) => `[${c.name}]\n${c.text}`).join("\n");
    },
  };
}
