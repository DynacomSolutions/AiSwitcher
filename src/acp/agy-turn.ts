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

interface SteerStepRow {
  userIdx: number;
  payload: Uint8Array | null;
  plannerIdx: number | null;
}

const hasStatusColumn = (db: Database): boolean => {
  const cols = db.query("PRAGMA table_info(steps)").all() as Array<{ name?: string }>;
  return cols.some((c) => c.name === "status");
};

const MAX_STEER_STEP_PAYLOAD_BYTES = 1024 * 1024;
const MAX_STEER_SCAN_ROWS = 256;
const utf8Decoder = new TextDecoder();

/** Normalizes user prompt text for deterministic full-text equality matching (never substring). */
function normalizeSteerText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim().replace(/\s+/g, " ");
}

/** Joins prompt text blocks into a canonical normalized string, or undefined when the prompt has no text (e.g. image-only). */
function canonicalSteerText(textBlocks: readonly string[]): string | undefined {
  const parts = textBlocks.map((b) => normalizeSteerText(b)).filter((b) => b !== "");
  if (parts.length === 0) return undefined;
  return normalizeSteerText(parts.join("\n"));
}

/**
 * Minimal wire-format protobuf field reader (returns field number -> length-delimited slices) used to extract the
 * exact user prompt text from agy's `step_type = 14` protobuf payload without loose substring scanning.
 * Returns undefined if the buffer is not valid protobuf wire format.
 */
function parseProtobufLengthDelimitedFields(buf: Uint8Array): Array<{ field: number; bytes: Uint8Array }> | undefined {
  const fields: Array<{ field: number; bytes: Uint8Array }> = [];
  let i = 0;
  while (i < buf.length) {
    let tag = 0;
    let shift = 0;
    let doneTag = false;
    while (i < buf.length) {
      const b = buf[i++]!;
      tag |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) {
        doneTag = true;
        break;
      }
      shift += 7;
      if (shift > 28) return undefined;
    }
    if (!doneTag) return undefined;
    const field = tag >>> 3;
    const wireType = tag & 7;
    if (field === 0) return undefined;
    if (wireType === 0) {
      let vShift = 0;
      let doneVal = false;
      while (i < buf.length) {
        const b = buf[i++]!;
        if ((b & 0x80) === 0) {
          doneVal = true;
          break;
        }
        vShift += 7;
        if (vShift > 63) return undefined;
      }
      if (!doneVal) return undefined;
    } else if (wireType === 1) {
      if (i + 8 > buf.length) return undefined;
      i += 8;
    } else if (wireType === 5) {
      if (i + 4 > buf.length) return undefined;
      i += 4;
    } else if (wireType === 2) {
      let len = 0;
      let lShift = 0;
      let doneLen = false;
      while (i < buf.length) {
        const b = buf[i++]!;
        len |= (b & 0x7f) << lShift;
        if ((b & 0x80) === 0) {
          doneLen = true;
          break;
        }
        lShift += 7;
        if (lShift > 28) return undefined;
      }
      if (!doneLen || len < 0 || i + len > buf.length) return undefined;
      fields.push({ field, bytes: buf.subarray(i, i + len) });
      i += len;
    } else {
      return undefined;
    }
  }
  return fields;
}

/**
 * Extracts exact normalized user-text candidates from an agy `step_type = 14` `step_payload`.
 * - Real agy protobuf (`top.field(19)` UserInput): extracts `field 2` (full user text) and `repeated field 3 -> field 1`
 *   (individual text items and their joined form, stripping any trailing `<runtime_info>...</runtime_info>` item if
 *   multiple items are present).
 * - Synthetic plain-text payloads (e.g. tests writing raw UTF-8): returns the normalized full decoded text (never
 *   matching substrings inside a different sentence).
 */
function extractUserStepTextCandidates(payload: Uint8Array | null): string[] {
  if (!payload || payload.length === 0) return [];
  const candidates = new Set<string>();
  const add = (raw: string): void => {
    const norm = normalizeSteerText(raw);
    if (norm !== "") candidates.add(norm);
  };

  const top = parseProtobufLengthDelimitedFields(payload);
  if (top !== undefined) {
    const f19 = top.find((f) => f.field === 19)?.bytes;
    if (f19) {
      const userInput = parseProtobufLengthDelimitedFields(f19);
      if (userInput !== undefined) {
        const f2Parts = userInput.filter((f) => f.field === 2).map((f) => utf8Decoder.decode(f.bytes));
        if (f2Parts.length > 0) add(f2Parts.join(""));
        const f3Items: string[] = [];
        for (const f of userInput) {
          if (f.field !== 3) continue;
          const itemFields = parseProtobufLengthDelimitedFields(f.bytes);
          if (!itemFields) continue;
          const itemText = itemFields
            .filter((sf) => sf.field === 1)
            .map((sf) => utf8Decoder.decode(sf.bytes))
            .join("");
          if (itemText !== "") f3Items.push(itemText);
        }
        if (f3Items.length > 0) {
          add(f3Items.join(""));
          add(f3Items.join("\n"));
          // agy sometimes appends a harness `<runtime_info>...</runtime_info>` item after the user's prompt blocks.
          const nonRuntimeItems = f3Items.filter((item) => !/^\s*<runtime_info>[\s\S]*<\/runtime_info>\s*$/.test(item));
          if (nonRuntimeItems.length > 0 && nonRuntimeItems.length < f3Items.length) {
            add(nonRuntimeItems.join(""));
            add(nonRuntimeItems.join("\n"));
          }
        }
        return [...candidates];
      }
      // `field 19` existed but failed to parse as a valid UserInput protobuf: fail closed rather than guessing.
      return [];
    }
  }

  // Plain-text fallback for non-protobuf payloads (e.g. unit-test synthetic steps): accept only valid UTF-8 without
  // embedded NUL bytes or decoding replacement characters, and require full normalized equality.
  let rawText: string;
  try {
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(payload);
  } catch {
    return [];
  }
  if (rawText.includes("\x00")) return [];
  add(rawText);
  return [...candidates];
}

const userStepsAfter = (startIndex: number) => (db: Database): SteerStepRow[] | undefined => {
  if (!hasStatusColumn(db)) return undefined;
  const rows = db
    .query(
      "SELECT i.idx AS userIdx, substr(i.step_payload, 1, ?) AS payload, " +
        "(SELECT MIN(p.idx) FROM steps p WHERE p.idx > i.idx AND p.step_type = ? AND p.status = ?) AS plannerIdx " +
        "FROM steps i " +
        "WHERE i.idx > ? AND i.step_type = ? " +
        "ORDER BY i.idx ASC " +
        "LIMIT ?",
    )
    .all(
      MAX_STEER_STEP_PAYLOAD_BYTES,
      PLANNER_STEP_TYPE,
      PLANNER_DONE_STATUS,
      startIndex,
      USER_STEP_TYPE,
      MAX_STEER_SCAN_ROWS,
    ) as Array<{ userIdx: number; payload: Uint8Array | string | null; plannerIdx: number | null }>;
  return rows.map((r) => ({
    userIdx: r.userIdx,
    payload: r.payload instanceof Uint8Array ? r.payload : typeof r.payload === "string" ? new TextEncoder().encode(r.payload) : null,
    plannerIdx: typeof r.plannerIdx === "number" ? r.plannerIdx : null,
  }));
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
  const probeSteerSync = (
    sessionId: string,
    mark: unknown,
    textBlocks: readonly string[],
    reserveOnly = false,
  ): { check: SteerConsumptionCheck; terminal: boolean } => {
    const m = mark as Mark | undefined;
    if (!m || typeof m.index !== "number") {
      return { check: { state: "unknown", evidence: { dbAvailable: false } }, terminal: true };
    }
    const expectedText = canonicalSteerText(textBlocks);
    if (expectedText === undefined) {
      // Non-text / image-only steer cannot be disambiguated by user text in SQLite steps: never claim arbitrary
      // later user steps; fail closed as unknown (`noVerifiableText`).
      return { check: { state: "unknown", evidence: { dbAvailable: true, noVerifiableText: true } }, terminal: true };
    }
    let used = matchedSteerIndicesBySession.get(sessionId);
    if (!used) {
      used = new Set<number>();
      matchedSteerIndicesBySession.set(sessionId, used);
    }
    const file = logOf(sessionId);
    let rows: SteerStepRow[] | undefined;
    try {
      rows = file ? withDb(file, userStepsAfter(m.index)) : undefined;
    } catch {
      rows = undefined;
    }
    if (rows === undefined) {
      return { check: { state: "unknown", evidence: { dbAvailable: false } }, terminal: false };
    }
    let userStepFound = false;
    for (const row of rows) {
      if (used.has(row.userIdx)) continue;
      const candidates = extractUserStepTextCandidates(row.payload);
      if (!candidates.includes(expectedText)) continue;
      userStepFound = true;
      if (reserveOnly) {
        used.add(row.userIdx);
        return {
          check: {
            state: "consumed",
            evidence: {
              dbAvailable: true,
              userStepIdx: row.userIdx,
              ...(row.plannerIdx !== null ? { plannerStepIdx: row.plannerIdx } : {}),
            },
          },
          terminal: true,
        };
      }
      if (row.plannerIdx !== null) {
        used.add(row.userIdx);
        return {
          check: {
            state: "consumed",
            evidence: { dbAvailable: true, userStepIdx: row.userIdx, plannerStepIdx: row.plannerIdx },
          },
          terminal: true,
        };
      }
    }
    return {
      check: { state: "unconsumed", evidence: { dbAvailable: true, userStepFound } },
      terminal: false,
    };
  };
  return {
    steerWaitMs: waitMs,
    createSteerWaitBudget(): () => number {
      const deadline = now() + waitMs;
      return () => Math.max(0, deadline - now());
    },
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
    steerConsumedSync(
      sessionId: string,
      mark: unknown,
      textBlocks: readonly string[],
      checkOpts?: { reserveOnly?: boolean },
    ): SteerConsumptionCheck {
      return probeSteerSync(sessionId, mark, textBlocks, checkOpts?.reserveOnly === true).check;
    },
    async steerConsumed(
      sessionId: string,
      mark: unknown,
      textBlocks: readonly string[],
      checkOpts?: { waitMs?: number; deadlineMs?: number; reserveOnly?: boolean },
    ): Promise<SteerConsumptionCheck> {
      const reserveOnly = checkOpts?.reserveOnly === true;
      const deadline =
        checkOpts?.deadlineMs !== undefined
          ? checkOpts.deadlineMs
          : now() + (checkOpts?.waitMs ?? waitMs);
      for (;;) {
        const { check, terminal } = probeSteerSync(sessionId, mark, textBlocks, reserveOnly);
        if (terminal || now() >= deadline) return check;
        await sleep(Math.min(STEP_MS, Math.max(1, deadline - now())));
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
