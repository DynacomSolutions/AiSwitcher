import { bannedGatewayModel } from "./banned-models.ts";
import { DROPPED_KEYS, FILE_SCAN_LIMIT_SLUG, STORED_URI, UNOWNED_FILE_SLUG, norm, pickLevelModel, type StoredFamily } from "./gemini-wire.ts";
import { isValidSessionKey, sessionKeyFromUserPromptId } from "./session-key.ts";
import { normalizeThoughtLevel, thoughtLevelFromBudget, type ThoughtLevel } from "./telemetry-labels.ts";

/**
 * The streaming form of the Gemini body rewrite (gemini-wire.ts: `withMemberProject`, `wrapGenerate`, `checkCodeAssistFileRefs`).
 *
 * A body over the replay cap is never held in memory. It passes through a constant-memory JSON reader that keeps the same checks as
 * the buffered path: the body is one strict JSON object (UTF-8, no byte order mark, no trailing comma), a top-level `project` is
 * replaced by the serving member's project (a second one is refused, a non-string one is refused), and a stored resource (a file
 * reference, a cached content, a corpus) is refused. Only keys (and the one `fileUri` value of a Code Assist body) are held, each up to
 * `CAPTURE_LIMIT` bytes. Every other string, such as a base64 video, is counted and skipped as it passes.
 *
 * The reader cannot refuse before the first byte leaves, so it never lets the body complete until the whole body has passed: the
 * closing brace of the top-level object is held back and written last. A refusal in the middle errors the stream, the upstream call
 * ends with an incomplete body that no parser accepts, and the caller answers the client with the refusal.
 *
 * Top-level members are written again as `,"key":value` with no space between them; every nested value passes byte for byte. A Code
 * Assist model call with no `project` gets `"project":"<id>"` as the LAST member (the order of members in a JSON object is not
 * significant, RFC 8259; the buffered path writes it first, which streaming cannot do before it has read the whole object).
 *
 * A public call names the base model in its path and the level in the body (`generationConfig.thinkingConfig.thinkingLevel`), but Code
 * Assist knows a level model only by its listed id `<base>-<level>`. The envelope `model` therefore goes AFTER the `request` member
 * (the level is only known once the request has passed): `{"project":..,"requestId":..,"request":{..},"model":".."}`. The reader keeps
 * the level (a few bytes) while the body passes and picks the id with the same rule as the buffered `levelModelId`.
 */

/** Why a streamed body is refused. `stored` is a stored resource (or a body too deeply nested to check, `slug` `file_scan_limit`). */
export type StreamFault =
  | { kind: "invalid" | "empty" | "duplicate" | "refuse" }
  | { kind: "stored"; family: StoredFamily; slug?: string }
  | { kind: "banned_model"; model: string };

export interface RewriteOptions {
  /** `code-assist`: `/v1internal:<method>`. `public`: `/v1beta/models/<m>:<method>`, wrapped in the Cloud Code envelope. */
  mode: "code-assist" | "public";
  /** The serving member's project. */
  project: string;
  /** Code Assist: add `project` when the body names none (a model method). */
  insert?: boolean;
  /** Public: the bytes that go before the client's object (see `generateEnvelopeStart`). */
  head?: string;
  /**
   * Public: the base model of the call and the live list ids. When set, the envelope `model` is written after the request, as the
   * listed level id (`<base>-<level>`) when the body names a level and the list holds that id, else the base. When unset, `head` holds the model.
   */
  model?: { base: string; known?: ReadonlySet<string> };
  /** Called once, when the whole body has passed, with the model that goes upstream (public: the envelope model; Code Assist: the body's top-level `model`, when it names one). */
  onModel?: (model: string) => void;
  /** Called once, when the whole body has passed, with a valid session key read from top-level, `request`, or `metadata` fields (never `contents`). */
  onSessionKey?: (sessionKey: string) => void;
  /** Called once, when the whole body has passed, with a thinking level derived from `generationConfig.thinkingConfig`. */
  onThoughtLevel?: (thoughtLevel: ThoughtLevel) => void;
  /** Builds the error that fails the stream (the caller maps it to its answer). */
  fail: (fault: StreamFault) => Error;
}

/** The longest key (and `fileUri` value) the reader holds. A longer one is refused. */
const CAPTURE_LIMIT = 64 * 1024;
/** The deepest nesting the reader follows. */
const MAX_DEPTH = 512;
/** The longest number or literal. */
const TOKEN_LIMIT = 1024;

const enc = new TextEncoder();

// Roles of the schema positions that the stored-resource check reads (public mode), as in `namesStoredResource`.
const IGN = 0;
const ROOT = 1; // an object read for top-level keys (the request, or a `generateContentRequest`)
const CONTENTS = 2; // the value of `contents` / `systemInstruction`: a content or a list of contents
const CONTENT_OBJ = 3;
const PARTS = 4; // the value of `parts`: a part or a list of parts
const PART_OBJ = 5;
const FR = 6; // the object of a `functionResponse`
const TOOLS = 7;
const TOOL_OBJ = 8;
const GCR_IF_OBJ = 9; // the value of `generateContentRequest`: read only when it is an object
const FR_IF_OBJ = 10; // the value of `functionResponse`: read only when it is an object
const GC_IF_OBJ = 11; // the top-level `generationConfig` / `generation_config`: read only when it is an object
const GC = 12;
const TC_IF_OBJ = 13; // its `thinkingConfig` / `thinking_config`
const TC = 14;
const CA_ROOT = 15; // Code Assist top-level object
const CA_REQ_IF_OBJ = 16; // Code Assist `request` member when it is an object
const CA_REQ = 17;
const CA_META_IF_OBJ = 18; // `metadata` member at root or under `request`
const CA_META = 19;

// What the reader does with the current top-level member.
const KEEP = 0;
const DROP = 1;
const PROJECT = 2;

// String modes.
const S_NONE = 0;
const S_KEY_CAP = 1;
const S_KEY_SKIP = 2;
const S_VAL_SKIP = 3;
const S_VAL_CAP = 4;
const S_VAL_SMALL = 5; // a short value (the thinking level, the Code Assist model): held up to `SMALL_LIMIT` bytes, longer is "some other string"

/** The longest raw `thinkingLevel` or top-level `model` value that is held. A level has at most 20 letters (6 bytes each when escaped). */
const SMALL_LIMIT = 256;
/** A level or model value that is not a string (or a string too long to be a level). */
const OTHER = Symbol("other");
type LevelValue = string | null | typeof OTHER | undefined;
/** The spelling of a config key: camel (`thinkingConfig`) or snake (`thinking_config`). Same precedence as `levelModelId`: camel first. */
type Spell = "c" | "s";
type SessionSlot =
  | "reqSid"
  | "topSid"
  | "reqCid"
  | "topCid"
  | "reqMetaSid"
  | "topMetaSid"
  | "reqMetaCid"
  | "topMetaCid"
  | "reqUpid"
  | "topUpid"
  | "reqMetaUpid"
  | "topMetaUpid";
interface TcSlot {
  level: { c?: LevelValue; s?: LevelValue };
  budget: { c?: number | null; s?: number | null };
}
interface GcSlot {
  /** `null`: the key was seen, its value is not an object. */
  tc: { c?: TcSlot | null; s?: TcSlot | null };
}

interface Frame {
  obj: boolean;
  /** Object: 0 after `{` (key or close), 1 after `,` (key), 2 after key (colon), 3 after colon (value), 4 after value (`,` or close). Array: 0 after `[`, 1 after `,`, 4 after value. */
  st: number;
  role: number;
  depth: number;
  /** The role of the next value (object: set by its key; array: the role of its elements). */
  nextRole: number;
  nextDepth: number;
  /** Code Assist: the key just read is `fileUri`, so a string value is held and checked. */
  fileUri: boolean;
  /** GC frame: its slot. TC frame: its slot. */
  slot?: GcSlot | TcSlot;
  /** The spelling of the config key just read (the value, when an object, goes to that slot). */
  spell?: Spell;
  /** TC frame: the level key just read. */
  lvlKey?: Spell;
  /** TC frame: the budget key just read. */
  bgtKey?: Spell;
  /** Code Assist top-level frame: the key just read is `model`. */
  modelKey?: boolean;
  /** Session key slot when the key just read is a session/conversation/user_prompt id at root, `request`, or `metadata`. */
  sessSlot?: SessionSlot;
}

const ws = (c: number): boolean => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isHex = (c: number): boolean => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
const NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

/**
 * The body, read and rewritten as it passes. The result is a stream with a different length: the caller sends it with no
 * `content-length`.
 */
export function rewriteGeminiBody(body: ReadableStream<Uint8Array>, opts: RewriteOptions): ReadableStream<Uint8Array> {
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(new Rewriter(opts)));
}

class Rewriter implements Transformer<Uint8Array, Uint8Array> {
  private readonly stack: Frame[] = [];
  /** 0 before the object, 1 inside it, 2 after it. */
  private phase = 0;
  private seen = 0;
  private members = 0;
  private projectSeen = 0;
  private action = KEEP;
  private sMode = S_NONE;
  private sEsc = 0;
  private hexLeft = 0;
  private sHasEsc = false;
  private cap = new Uint8Array(256);
  private capLen = 0;
  private inTok = false;
  private tok = "";
  private pass = false;
  private runStart = 0;
  private chunk: Uint8Array = new Uint8Array(0);
  private ctrl!: TransformStreamDefaultController<Uint8Array>;
  private readonly dec = new TextDecoder("utf-8", { fatal: true });
  private readonly publicMode: boolean;
  /** Public or Code Assist: the `generationConfig` slots (a repeated key replaces the earlier one, as `JSON.parse` does). */
  private readonly gc: { c?: GcSlot | null; s?: GcSlot | null } = {};
  /** Code Assist: the top-level `model` string. */
  private envModel: string | undefined;
  /** Streamed session key candidates captured from top-level, `request`, or `metadata` (never `contents`). */
  private readonly sess: Partial<Record<SessionSlot, string>> = {};
  private smallOver = false;

  constructor(private readonly opts: RewriteOptions) {
    this.publicMode = opts.mode === "public";
  }

  private fault(f: StreamFault): Error {
    return this.opts.fail(f);
  }

  private emit(text: string | Uint8Array): void {
    this.ctrl.enqueue(typeof text === "string" ? enc.encode(text) : text);
  }

  private passOn(i: number): void {
    this.pass = true;
    this.runStart = i;
  }

  private passOff(i: number): void {
    if (this.pass && i > this.runStart) this.ctrl.enqueue(this.chunk.subarray(this.runStart, i));
    this.pass = false;
  }

  transform(chunk: Uint8Array, ctrl: TransformStreamDefaultController<Uint8Array>): void {
    if (chunk.length === 0) return;
    this.ctrl = ctrl;
    this.chunk = chunk;
    try {
      this.dec.decode(chunk, { stream: true });
    } catch {
      throw this.fault({ kind: "refuse" });
    }
    this.seen += chunk.length;
    this.runStart = 0;
    const n = chunk.length;
    let i = 0;
    while (i < n) {
      if (this.sMode !== S_NONE) {
        i = this.scanString(i, n);
        continue;
      }
      const c = chunk[i] as number;
      if (this.inTok) {
        if (ws(c) || c === 0x2c || c === 0x5d || c === 0x7d) this.endToken(i);
        else {
          if (this.tok.length >= TOKEN_LIMIT) throw this.fault({ kind: "invalid" });
          this.tok += String.fromCharCode(c);
          i++;
        }
        continue;
      }
      if (this.phase === 2) {
        if (!ws(c)) throw this.fault({ kind: "invalid" });
        i++;
        continue;
      }
      if (this.phase === 0) {
        if (ws(c)) {
          i++;
          continue;
        }
        if (c === 0xef) throw this.fault({ kind: "refuse" }); // a byte order mark
        if (c !== 0x7b) throw this.fault({ kind: "invalid" });
        this.phase = 1;
        this.stack.push({ obj: true, st: 0, role: this.publicMode ? ROOT : CA_ROOT, depth: 0, nextRole: IGN, nextDepth: 0, fileUri: false });
        this.emit(`${this.opts.head ?? ""}{`);
        i++;
        continue;
      }
      if (ws(c)) {
        i++;
        continue;
      }
      i = this.structural(c, i);
    }
    // A run that goes on in the next chunk is written now and starts again at its first byte.
    if (this.pass && n > this.runStart) this.ctrl.enqueue(chunk.subarray(this.runStart, n));
  }

  flush(ctrl: TransformStreamDefaultController<Uint8Array>): void {
    this.ctrl = ctrl;
    try {
      this.dec.decode();
    } catch {
      throw this.fault({ kind: "refuse" });
    }
    if (this.seen === 0) {
      if (this.publicMode) throw this.fault({ kind: "empty" });
      return; // an empty Code Assist body passes as it came
    }
    if (this.phase !== 2 || this.inTok || this.sMode !== S_NONE) throw this.fault({ kind: "invalid" });
    const resolvedSession = this.resolvedSessionKey();
    if (resolvedSession !== undefined) this.opts.onSessionKey?.(resolvedSession);
    const resolvedThought = this.resolvedThoughtLevel();
    if (resolvedThought !== undefined) this.opts.onThoughtLevel?.(resolvedThought);
    if (this.publicMode) {
      const m = this.opts.model;
      if (m) {
        const id = pickLevelModel(m.base, this.level(), m.known ?? new Set<string>());
        const banned = bannedGatewayModel(id);
        if (banned) throw this.fault({ kind: "banned_model", model: banned });
        this.opts.onModel?.(id);
        this.emit(`},"model":${JSON.stringify(id)}}`);
      } else this.emit("}}");
    } else {
      if (this.envModel !== undefined) {
        const cleaned = this.envModel.replace(/^models\//i, "");
        const banned = bannedGatewayModel(cleaned);
        if (banned) throw this.fault({ kind: "banned_model", model: banned });
        this.opts.onModel?.(cleaned);
      }
      if (this.opts.insert && this.projectSeen === 0) this.emit(`${this.members > 0 ? "," : ""}"project":${JSON.stringify(this.opts.project)}`);
      this.emit("}");
    }
  }

  /** The thinking level of the request, resolved as `levelModelId` does (camel before snake at each step, `??` on the level). */
  private level(): LevelValue {
    const g = this.gc.c ?? this.gc.s;
    const t = g ? (g.tc.c ?? g.tc.s) : undefined;
    return t ? (t.level.c ?? t.level.s) : undefined;
  }

  private resolvedThoughtLevel(): ThoughtLevel | undefined {
    const lvl = this.level();
    if (typeof lvl === "string") {
      const normLevel = normalizeThoughtLevel(lvl);
      if (normLevel !== undefined) return normLevel;
    }
    const g = this.gc.c ?? this.gc.s;
    const t = g ? (g.tc.c ?? g.tc.s) : undefined;
    const bgt = t ? (t.budget.c ?? t.budget.s) : undefined;
    return typeof bgt === "number" ? thoughtLevelFromBudget(bgt) : undefined;
  }

  private resolvedSessionKey(): string | undefined {
    for (const slot of [
      "reqSid",
      "topSid",
      "reqCid",
      "topCid",
      "reqMetaSid",
      "topMetaSid",
      "reqMetaCid",
      "topMetaCid",
    ] as const) {
      const v = this.sess[slot];
      if (v !== undefined && isValidSessionKey(v)) return v;
    }
    for (const slot of ["reqUpid", "topUpid", "reqMetaUpid", "topMetaUpid"] as const) {
      const parsed = sessionKeyFromUserPromptId(this.sess[slot]);
      if (parsed !== undefined) return parsed;
    }
    return undefined;
  }

  /** One structural byte: the delimiter or the start of a value, an object key or a colon. Returns the next index. */
  private structural(c: number, i: number): number {
    const f = this.stack[this.stack.length - 1] as Frame;
    if (f.obj) {
      switch (f.st) {
        case 0:
        case 1:
          if (c === 0x7d && f.st === 0) return this.close(i);
          if (c !== 0x22) throw this.fault({ kind: "invalid" });
          this.startKey(f);
          return i + 1;
        case 2:
          if (c !== 0x3a) throw this.fault({ kind: "invalid" });
          f.st = 3;
          return i + 1;
        case 3:
          return this.startValue(f, c, i);
        default:
          if (c === 0x2c) {
            f.st = 1;
            return i + 1;
          }
          if (c === 0x7d) return this.close(i);
          throw this.fault({ kind: "invalid" });
      }
    }
    if (f.st === 4) {
      if (c === 0x2c) {
        f.st = 1;
        return i + 1;
      }
      if (c === 0x5d) return this.close(i);
      throw this.fault({ kind: "invalid" });
    }
    if (c === 0x5d && f.st === 0) return this.close(i);
    return this.startValue(f, c, i);
  }

  private startKey(f: Frame): void {
    const capture = this.stack.length === 1 || !this.publicMode || f.role !== IGN;
    this.sMode = capture ? S_KEY_CAP : S_KEY_SKIP;
    this.sEsc = 0;
    this.sHasEsc = false;
    this.capLen = 0;
    if (capture) this.push(0x22);
  }

  private push(c: number): void {
    if (this.capLen >= CAPTURE_LIMIT) throw this.fault({ kind: "stored", family: "files", slug: FILE_SCAN_LIMIT_SLUG });
    if (this.capLen === this.cap.length) {
      const bigger = new Uint8Array(this.cap.length * 2);
      bigger.set(this.cap);
      this.cap = bigger;
    }
    this.cap[this.capLen++] = c;
  }

  private pushSmall(c: number): void {
    if (this.capLen < SMALL_LIMIT) this.cap[this.capLen++] = c;
    else this.smallOver = true;
  }

  /** Reads string bytes from index `i`; returns the next index. The closing quote ends the string. */
  private scanString(i: number, n: number): number {
    const chunk = this.chunk;
    const small = this.sMode === S_VAL_SMALL;
    const capture = this.sMode === S_KEY_CAP || this.sMode === S_VAL_CAP || small;
    while (i < n) {
      if (this.sEsc === 0 && !capture) {
        // The bulk of a body (base64 media) is plain string bytes: skip them in a tight loop.
        let c = chunk[i] as number;
        while (c !== 0x22 && c !== 0x5c && c >= 0x20) {
          if (++i >= n) return i;
          c = chunk[i] as number;
        }
      }
      const c = chunk[i] as number;
      if (this.sEsc === 0) {
        if (c === 0x22) {
          if (small) this.pushSmall(c);
          else if (capture) this.push(c);
          this.endString(i + 1);
          return i + 1;
        }
        if (c === 0x5c) {
          this.sEsc = 1;
          this.sHasEsc = true;
        } else if (c < 0x20) throw this.fault({ kind: "invalid" });
      } else if (this.sEsc === 1) {
        if (c === 0x75) {
          this.sEsc = 2;
          this.hexLeft = 4;
        } else if (c === 0x22 || c === 0x5c || c === 0x2f || c === 0x62 || c === 0x66 || c === 0x6e || c === 0x72 || c === 0x74) this.sEsc = 0;
        else throw this.fault({ kind: "invalid" });
      } else {
        if (!isHex(c)) throw this.fault({ kind: "invalid" });
        if (--this.hexLeft === 0) this.sEsc = 0;
      }
      if (small) this.pushSmall(c);
      else if (capture) this.push(c);
      i++;
    }
    return i;
  }

  private captured(): string {
    const raw = this.cap.subarray(0, this.capLen);
    const text = new TextDecoder().decode(raw);
    if (!this.sHasEsc) return text.slice(1, -1);
    try {
      return JSON.parse(text) as string;
    } catch {
      throw this.fault({ kind: "invalid" });
    }
  }

  private endString(end: number): void {
    const mode = this.sMode;
    this.sMode = S_NONE;
    const f = this.stack[this.stack.length - 1] as Frame;
    if (mode === S_KEY_CAP) {
      this.onKey(f, this.captured());
      f.st = 2;
    } else if (mode === S_KEY_SKIP) {
      f.st = 2;
    } else if (mode === S_VAL_SMALL) {
      const over = this.smallOver;
      this.smallOver = false;
      const value = over ? OTHER : this.captured();
      if (f.lvlKey) (f.slot as TcSlot).level[f.lvlKey] = value;
      else if (f.modelKey && typeof value === "string") {
        this.envModel = value;
        const banned = bannedGatewayModel(value);
        if (banned) throw this.fault({ kind: "banned_model", model: banned });
      }
      else if (f.sessSlot && typeof value === "string") this.sess[f.sessSlot] = value;
      this.valueDone(end);
    } else {
      if (mode === S_VAL_CAP && STORED_URI.test(this.captured().trim())) throw this.fault({ kind: "stored", family: "files", slug: UNOWNED_FILE_SLUG });
      this.valueDone(end);
    }
  }

  private assignSessionSlot(f: Frame, key: string, inRequest: boolean, inMeta: boolean): void {
    if (key === "sessionId" || key === "session_id") {
      f.sessSlot = inMeta ? (inRequest ? "reqMetaSid" : "topMetaSid") : (inRequest ? "reqSid" : "topSid");
      this.sess[f.sessSlot] = undefined;
    } else if (key === "conversationId" || key === "conversation_id") {
      f.sessSlot = inMeta ? (inRequest ? "reqMetaCid" : "topMetaCid") : (inRequest ? "reqCid" : "topCid");
      this.sess[f.sessSlot] = undefined;
    } else if (key === "userPromptId" || key === "user_prompt_id") {
      f.sessSlot = inMeta ? (inRequest ? "reqMetaUpid" : "topMetaUpid") : (inRequest ? "reqUpid" : "topUpid");
      this.sess[f.sessSlot] = undefined;
    }
  }

  private onKey(f: Frame, key: string): void {
    f.fileUri = false;
    f.nextRole = IGN;
    f.nextDepth = f.depth;
    f.lvlKey = undefined;
    f.bgtKey = undefined;
    f.modelKey = false;
    f.sessSlot = undefined;
    const nk = norm(key);
    if (!this.publicMode && nk === "fileuri") f.fileUri = true;
    if (!this.publicMode && this.stack.length === 1 && key === "model") {
      f.modelKey = true;
      this.envModel = undefined; // a repeated key: the last one wins, as in `JSON.parse`
    }
    if (this.stack.length === 1) {
      this.action = KEEP;
      if (this.publicMode ? DROPPED_KEYS.has(nk) : key === "project") this.action = this.publicMode ? DROP : PROJECT;
      if (this.action === PROJECT && this.projectSeen++ > 0) throw this.fault({ kind: "duplicate" });
      if (this.action === DROP) return;
      this.emit(`${this.members++ > 0 ? "," : ""}${this.action === PROJECT ? '"project"' : ""}`);
      if (this.action === KEEP) this.emit(this.cap.slice(0, this.capLen));
      this.emit(":");
    }
    switch (f.role) {
      case CA_ROOT:
        this.assignSessionSlot(f, key, false, false);
        if (key === "request") f.nextRole = CA_REQ_IF_OBJ;
        else if (key === "metadata") f.nextRole = CA_META_IF_OBJ;
        else if (key === "generationConfig" || key === "generation_config") {
          const spell: Spell = key === "generationConfig" ? "c" : "s";
          this.gc[spell] = null;
          f.spell = spell;
          f.nextRole = GC_IF_OBJ;
        }
        break;
      case CA_REQ:
        this.assignSessionSlot(f, key, true, false);
        if (key === "metadata") f.nextRole = CA_META_IF_OBJ;
        else if (key === "generationConfig" || key === "generation_config") {
          const spell: Spell = key === "generationConfig" ? "c" : "s";
          this.gc[spell] = null;
          f.spell = spell;
          f.nextRole = GC_IF_OBJ;
        }
        break;
      case CA_META:
        this.assignSessionSlot(f, key, f.depth > 0, true);
        break;
      case ROOT:
        if (this.stack.length === 1) {
          this.assignSessionSlot(f, key, false, false);
          if (key === "metadata") f.nextRole = CA_META_IF_OBJ;
          if (key === "generationConfig" || key === "generation_config") {
            const spell: Spell = key === "generationConfig" ? "c" : "s";
            this.gc[spell] = null; // a repeated key replaces the earlier value, whatever it was
            f.spell = spell;
            f.nextRole = GC_IF_OBJ;
          }
        }
        if (nk === "cachedcontent") throw this.fault({ kind: "stored", family: "cachedContents" });
        if (nk === "contents" || nk === "systeminstruction") f.nextRole = CONTENTS;
        else if (nk === "tools") f.nextRole = TOOLS;
        else if (nk === "generatecontentrequest") {
          f.nextRole = GCR_IF_OBJ;
          f.nextDepth = f.depth + 1;
        }
        break;
      case GC:
        if (key === "thinkingConfig" || key === "thinking_config") {
          const spell: Spell = key === "thinkingConfig" ? "c" : "s";
          (f.slot as GcSlot).tc[spell] = null;
          f.spell = spell;
          f.nextRole = TC_IF_OBJ;
        }
        break;
      case TC:
        if (key === "thinkingLevel" || key === "thinking_level") {
          const spell: Spell = key === "thinkingLevel" ? "c" : "s";
          (f.slot as TcSlot).level[spell] = OTHER; // until the value shows a string or null
          f.lvlKey = spell;
        } else if (key === "thinkingBudget" || key === "thinking_budget") {
          const spell: Spell = key === "thinkingBudget" ? "c" : "s";
          (f.slot as TcSlot).budget[spell] = null;
          f.bgtKey = spell;
        }
        break;
      case CONTENT_OBJ:
        if (nk === "parts") {
          f.nextRole = PARTS;
          f.nextDepth = 0;
        }
        break;
      case PART_OBJ:
        if (nk === "filedata") throw this.fault({ kind: "stored", family: "files", slug: UNOWNED_FILE_SLUG });
        if (nk === "functionresponse") f.nextRole = FR_IF_OBJ;
        break;
      case FR:
        if (nk === "parts") {
          if (f.depth + 1 > 6) throw this.fault({ kind: "stored", family: "files", slug: FILE_SCAN_LIMIT_SLUG });
          f.nextRole = PARTS;
          f.nextDepth = f.depth + 1;
        }
        break;
      case TOOL_OBJ:
        if (nk === "filesearch" || nk === "retrieval") throw this.fault({ kind: "stored", family: "corpora" });
        break;
    }
  }

  private startValue(f: Frame, c: number, i: number): number {
    const rootMember = this.stack.length === 1;
    if (rootMember && this.action === PROJECT) {
      // The member's own project replaces the client's value. Only a string can be replaced.
      if (c !== 0x22) throw this.fault({ kind: "refuse" });
      this.emit(JSON.stringify(this.opts.project));
      this.beginString(S_VAL_SKIP);
      return i + 1;
    }
    if (rootMember && this.action === KEEP) this.passOn(i);
    if (c === 0x7b || c === 0x5b) {
      if (this.stack.length >= MAX_DEPTH) throw this.fault({ kind: "stored", family: "files", slug: FILE_SCAN_LIMIT_SLUG });
      const isObj = c === 0x7b;
      let role = IGN;
      let depth = 0;
      if (this.publicMode) {
        role = f.nextRole;
        depth = f.nextDepth;
        if (role === GCR_IF_OBJ) {
          if (!isObj) role = IGN;
          else if (depth > 2) throw this.fault({ kind: "stored", family: "files", slug: FILE_SCAN_LIMIT_SLUG });
          else role = ROOT;
        } else if (role === FR_IF_OBJ) role = isObj ? FR : IGN;
        else if (role === GC_IF_OBJ) role = isObj ? GC : IGN;
        else if (role === TC_IF_OBJ) role = isObj ? TC : IGN;
        else if (role === CA_META_IF_OBJ) role = isObj ? CA_META : IGN;
        else if (isObj) role = role === CONTENTS ? CONTENT_OBJ : role === PARTS ? PART_OBJ : role === TOOLS ? TOOL_OBJ : role;
      } else {
        role = f.nextRole;
        depth = f.role === CA_REQ ? 1 : f.nextDepth;
        if (role === CA_REQ_IF_OBJ) role = isObj ? CA_REQ : IGN;
        else if (role === CA_META_IF_OBJ) role = isObj ? CA_META : IGN;
        else if (role === GC_IF_OBJ) role = isObj ? GC : IGN;
        else if (role === TC_IF_OBJ) role = isObj ? TC : IGN;
        else role = IGN;
      }
      let nextRole = IGN;
      if (!isObj) nextRole = role === CONTENTS ? CONTENT_OBJ : role === PARTS ? PART_OBJ : role === TOOLS ? TOOL_OBJ : IGN;
      const frame: Frame = { obj: isObj, st: 0, role, depth, nextRole, nextDepth: depth, fileUri: false };
      if (role === GC) {
        const slot: GcSlot = { tc: {} };
        this.gc[f.spell as Spell] = slot;
        frame.slot = slot;
      } else if (role === TC) {
        const slot: TcSlot = { level: {}, budget: {} };
        (f.slot as GcSlot).tc[f.spell as Spell] = slot;
        frame.slot = slot;
      }
      this.stack.push(frame);
      return i + 1;
    }
    if (c === 0x22) {
      const small = f.obj && (f.lvlKey !== undefined || f.modelKey === true || f.sessSlot !== undefined);
      this.beginString(small ? S_VAL_SMALL : !f.obj || !f.fileUri ? S_VAL_SKIP : S_VAL_CAP);
      this.smallOver = false;
      if (this.sMode === S_VAL_CAP) this.push(0x22);
      else if (small) this.pushSmall(0x22);
      return i + 1;
    }
    if (c === 0x2d || isDigit(c) || c === 0x74 || c === 0x66 || c === 0x6e) {
      this.inTok = true;
      this.tok = String.fromCharCode(c);
      return i + 1;
    }
    throw this.fault({ kind: "invalid" });
  }

  private beginString(mode: number): void {
    this.sMode = mode;
    this.sEsc = 0;
    this.sHasEsc = false;
    this.capLen = 0;
  }

  private endToken(i: number): void {
    const t = this.tok;
    this.inTok = false;
    this.tok = "";
    if (!(t === "true" || t === "false" || t === "null" || NUMBER.test(t))) throw this.fault({ kind: "invalid" });
    const f = this.stack[this.stack.length - 1] as Frame;
    if (t === "null" && f.obj && f.lvlKey) (f.slot as TcSlot).level[f.lvlKey] = null; // `null ?? snake`: the snake level counts
    if (f.obj && f.bgtKey && NUMBER.test(t)) (f.slot as TcSlot).budget[f.bgtKey] = Number(t);
    this.valueDone(i);
  }

  /** A value ended at index `end` (exclusive): the member that holds it is complete. */
  private valueDone(end: number): void {
    const f = this.stack[this.stack.length - 1] as Frame;
    f.st = 4;
    if (this.stack.length === 1) this.passOff(end);
  }

  /** The closing bracket at index `i` of the current container. */
  private close(i: number): number {
    this.stack.pop();
    if (this.stack.length === 0) {
      // The top-level brace is held back: it is written when the whole body has passed (see the head of this file).
      this.phase = 2;
    } else this.valueDone(i + 1);
    return i + 1;
  }
}
