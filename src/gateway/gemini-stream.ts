import { DROPPED_KEYS, FILE_SCAN_LIMIT_SLUG, STORED_URI, UNOWNED_FILE_SLUG, norm, type StoredFamily } from "./gemini-wire.ts";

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
 */

/** Why a streamed body is refused. `stored` is a stored resource (or a body too deeply nested to check, `slug` `file_scan_limit`). */
export type StreamFault = { kind: "invalid" | "empty" | "duplicate" | "refuse" } | { kind: "stored"; family: StoredFamily; slug?: string };

export interface RewriteOptions {
  /** `code-assist`: `/v1internal:<method>`. `public`: `/v1beta/models/<m>:<method>`, wrapped in the Cloud Code envelope. */
  mode: "code-assist" | "public";
  /** The serving member's project. */
  project: string;
  /** Code Assist: add `project` when the body names none (a model method). */
  insert?: boolean;
  /** Public: the bytes that go before the client's object (see `generateEnvelopeHead`). */
  head?: string;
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
        this.stack.push({ obj: true, st: 0, role: this.publicMode ? ROOT : IGN, depth: 0, nextRole: IGN, nextDepth: 0, fileUri: false });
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
    if (this.publicMode) this.emit("}}");
    else {
      if (this.opts.insert && this.projectSeen === 0) this.emit(`${this.members > 0 ? "," : ""}"project":${JSON.stringify(this.opts.project)}`);
      this.emit("}");
    }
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

  /** Reads string bytes from index `i`; returns the next index. The closing quote ends the string. */
  private scanString(i: number, n: number): number {
    const chunk = this.chunk;
    const capture = this.sMode === S_KEY_CAP || this.sMode === S_VAL_CAP;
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
          if (capture) this.push(c);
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
      if (capture) this.push(c);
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
    } else {
      if (mode === S_VAL_CAP && STORED_URI.test(this.captured().trim())) throw this.fault({ kind: "stored", family: "files", slug: UNOWNED_FILE_SLUG });
      this.valueDone(end);
    }
  }

  private onKey(f: Frame, key: string): void {
    f.fileUri = false;
    f.nextRole = IGN;
    f.nextDepth = f.depth;
    const nk = norm(key);
    if (!this.publicMode && nk === "fileuri") f.fileUri = true;
    if (this.stack.length === 1) {
      this.action = KEEP;
      if (this.publicMode ? DROPPED_KEYS.has(nk) : key === "project") this.action = this.publicMode ? DROP : PROJECT;
      if (this.action === PROJECT && this.projectSeen++ > 0) throw this.fault({ kind: "duplicate" });
      if (this.action === DROP) return;
      this.emit(`${this.members++ > 0 ? "," : ""}${this.action === PROJECT ? '"project"' : ""}`);
      if (this.action === KEEP) this.emit(this.cap.slice(0, this.capLen));
      this.emit(":");
    }
    if (!this.publicMode) return;
    switch (f.role) {
      case ROOT:
        if (nk === "cachedcontent") throw this.fault({ kind: "stored", family: "cachedContents" });
        if (nk === "contents" || nk === "systeminstruction") f.nextRole = CONTENTS;
        else if (nk === "tools") f.nextRole = TOOLS;
        else if (nk === "generatecontentrequest") {
          f.nextRole = GCR_IF_OBJ;
          f.nextDepth = f.depth + 1;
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
        else if (isObj) role = role === CONTENTS ? CONTENT_OBJ : role === PARTS ? PART_OBJ : role === TOOLS ? TOOL_OBJ : role;
      }
      let nextRole = IGN;
      if (!isObj) nextRole = role === CONTENTS ? CONTENT_OBJ : role === PARTS ? PART_OBJ : role === TOOLS ? TOOL_OBJ : IGN;
      this.stack.push({ obj: isObj, st: 0, role, depth, nextRole, nextDepth: depth, fileUri: false });
      return i + 1;
    }
    if (c === 0x22) {
      this.beginString(!f.obj || !f.fileUri ? S_VAL_SKIP : S_VAL_CAP);
      if (this.sMode === S_VAL_CAP) this.push(0x22);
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
