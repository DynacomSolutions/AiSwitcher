/**
 * ZCode asks a question (AskUserQuestion) with an ACP `elicitation/create` form. Its schema holds, for question i, a
 * field `q_<i>` (a string with `oneOf` choices, the last one `__skip__`) and a free-text field `q_<i>_other`.
 *
 * T3 Code (0.1.7, measured in its binary) reads such a form on its generic path for an agent that is not a registry
 * agent: a card per schema field, the question from `description`, and option buttons only from `enum` values (the
 * button label is the value; `oneOf` and `enumNames` are ignored). Its Factory Droid card is used only when the agent is
 * the registry agent `factory-droid`. A form with no `enum` shows free text and the choices are lost. The answer is the
 * clicked value or typed text under the field key; keys that are not schema fields are dropped.
 *
 * This module rewrites each ZCode question into `q_<i>: {type: string, title, description, enum}` and maps the answer
 * back: a value in the enum goes to `q_<i>` as the original value, any other text goes to `q_<i>_other`. The skip choice
 * stays as an option, and no field is required, so one blank answer never cancels the form. A form it does not
 * recognise is left unchanged.
 */

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined);
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

export const SKIP_VALUE = "__skip__";

/**
 * One question: its agent field id and the agent value of each button label. `kimi` marks a Kimi Code question: its
 * field is `q<i>`, there is no `_other` companion, and a value that is not a declared option is dropped by Kimi.
 */
export interface QuestionMap {
  zcodeId: string;
  choices: Map<string, string>;
  kimi?: "single" | "multi";
}

/** Maps a rewritten form's answer back to the ZCode fields, by field id. */
export type FormMap = Map<string, QuestionMap>;

/** The form as T3 gets it, and the map to translate its answer. Undefined when the form is not a ZCode or Kimi question form. */
export function toButtonForm(params: Json): { params: Json; map: FormMap } | undefined {
  if (params.mode !== "form") return undefined;
  const schema = obj(params.requestedSchema);
  const props = obj(schema?.properties);
  if (!props) return undefined;
  return toZcodeForm(params, schema!, props) ?? toKimiForm(params, schema!, props);
}

function toZcodeForm(params: Json, schema: Json, props: Json): { params: Json; map: FormMap } | undefined {
  const ids = Object.keys(props).filter((k) => /^q_\d+$/.test(k));
  if (ids.length === 0 || Object.keys(props).length !== ids.length * 2) return undefined;
  const properties: Json = {};
  const map: FormMap = new Map();
  for (const id of ids) {
    const field = obj(props[id]);
    if (!field || field.type !== "string" || obj(props[`${id}_other`])?.type !== "string") return undefined;
    const title = text(field.title);
    const oneOf = Array.isArray(field.oneOf) ? field.oneOf : undefined;
    if (!title || !oneOf) return undefined;
    const choices = new Map<string, string>();
    for (const raw of oneOf) {
      const o = obj(raw);
      const value = text(o?.const);
      if (!o || value === undefined) continue;
      let label = text(o.title) ?? value;
      for (let n = 2; choices.has(label); n += 1) label = `${text(o.title) ?? value} (${n})`;
      choices.set(label, value);
    }
    if ([...choices.values()].every((v) => v === SKIP_VALUE)) return undefined;
    properties[id] = { type: "string", title, description: title, enum: [...choices.keys()] };
    map.set(id, { zcodeId: id, choices });
  }
  return { params: { ...params, requestedSchema: { ...schema, type: "object", properties, required: [] } }, map };
}

/**
 * The client's answer to a rewritten form, with the ZCode field names. A button gives its original value; other text
 * gives the typed text in the `_other` field. Anything that is not an accepted answer passes unchanged.
 */
export function fromButtonAnswer(result: Json, map: FormMap, onUnmatched?: (id: string) => void, onClosed?: (action: string) => void): Json {
  if ([...map.values()].some((q) => q.kimi !== undefined)) return fromKimiAnswer(result, map, onUnmatched, onClosed);
  if (result.action !== "accept") return result;
  const content = obj(result.content);
  if (!content) return result;
  const out: Json = {};
  for (const [qid, q] of map) {
    const picked = content[qid];
    if (typeof picked !== "string" || picked.trim() === "") continue;
    const value = q.choices.get(picked);
    if (value !== undefined) out[q.zcodeId] = value;
    else out[`${q.zcodeId}_other`] = picked;
  }
  return { ...result, content: out };
}

/** The labels of a `oneOf` or `anyOf` list (const and title), in order; a repeated label gets a number. Empty when none. */
function choiceLabels(list: unknown): Map<string, string> {
  const choices = new Map<string, string>();
  if (!Array.isArray(list)) return choices;
  for (const raw of list) {
    const o = obj(raw);
    const value = text(o?.const);
    if (!o || value === undefined) continue;
    const base = text(o.title) ?? value;
    let label = base;
    for (let n = 2; choices.has(label); n += 1) label = `${base} (${n})`;
    choices.set(label, value);
  }
  return choices;
}

/**
 * Kimi Code (@moonshot-ai/kimi-code 2.5.2, acp-server `questionRequestToElicitationParams`) asks AskUserQuestion with a
 * form of fields `q<i>`: a string with `oneOf` {const, title, description}, or for a multi-select an array with
 * `items.anyOf`. T3 0.1.7 decodes the request with effect-acp first (its `ElicitationPropertySchema`: a string field
 * may carry `enum` and `oneOf`, an array field has no `enum` key, so a top-level `enum` on it is stripped), then builds
 * card options from a top-level `enum` only (v0.1.7 source, packages/provider-acp adapter.ts). So `oneOf` shows as free
 * text with no options, and an array field shows no options at all. Each field is rewritten as `type: "string"` with
 * `enum`. A multi-select therefore offers one pick, its options are also listed in the description ("Options: A, B, C")
 * so a typed answer can name several, and fromKimiAnswer turns the answer back into a list. Title and `required` stay.
 * Kimi keeps an answer only when it is a declared label (`elicitationResponseToQuestionAnswers`), see fromButtonAnswer.
 */
function toKimiForm(params: Json, schema: Json, props: Json): { params: Json; map: FormMap } | undefined {
  const ids = Object.keys(props);
  if (ids.length === 0 || !ids.every((k) => /^q\d+$/.test(k))) return undefined;
  const properties: Json = {};
  const map: FormMap = new Map();
  for (const id of ids) {
    const field = obj(props[id]);
    if (!field) return undefined;
    if (field.type === "string") {
      const choices = choiceLabels(field.oneOf);
      if (choices.size === 0) return undefined;
      const { oneOf: _drop, ...rest } = field;
      properties[id] = { ...rest, enum: [...choices.keys()] };
      map.set(id, { zcodeId: id, choices, kimi: "single" });
    } else if (field.type === "array") {
      const items = obj(field.items);
      const choices = choiceLabels(items?.anyOf);
      if (!items || choices.size === 0) return undefined;
      const labels = [...choices.keys()];
      const { type: _t, items: _i, minItems: _min, maxItems: _max, enum: _e, description, ...rest } = field;
      const question = questionText(params, ids.length, ids.indexOf(id));
      const lines = [question, typeof description === "string" && description.trim() !== "" ? description : undefined, `Options: ${labels.join(", ")}`];
      properties[id] = { ...rest, type: "string", description: lines.filter((l) => l !== undefined).join("\n"), enum: labels };
      map.set(id, { zcodeId: id, choices, kimi: "multi" });
    } else return undefined;
  }
  return { params: { ...params, requestedSchema: { ...schema, properties } }, map };
}

/** The question text of field `index` from the form message (Kimi joins the question texts with a newline), if clear. */
function questionText(params: Json, count: number, index: number): string | undefined {
  const message = text(params.message);
  if (message === undefined) return undefined;
  if (count === 1) return message;
  const lines = message.split("\n");
  return lines.length === count ? lines[index] : undefined;
}

const RECOMMENDED = /\s*\(\s*recommended\s*\)\s*$/i;
const YES = new Set(["yes", "y", "ok", "okay", "approve", "approved", "go", "go ahead", "sure", "yes please"]);
const NEGATIVE = ["no", "not", "reject", "cancel", "stop", "don't", "dont", "won't", "wont", "can't", "cant", "never", "skip", "abort", "later", "decline", "deny", "keep"];
const clean = (v: string): string => v.replace(/[\u2018\u2019]/g, "'").trim().toLowerCase().replace(/\s+/g, " ");
const hasWord = (haystack: string, word: string): boolean => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(haystack);

/**
 * The declared option that a typed answer names, or undefined. Kimi accepts only its own labels, so typed text is
 * mapped with three rules only, tried in this order, and a rule that finds two candidates is no match:
 * (a) the label itself, case and spaces ignored; the full label first, then the label without a trailing "(Recommended)";
 * (b) an option number ("2", "option 2", "#2"), only when no label contains a digit;
 * (c) a lone yes word, for the one option marked "(Recommended)", only when no other label holds that word as a whole
 *     word and the Recommended label holds no negative word (NEGATIVE: no, not, reject, cancel, stop, don't, never,
 *     skip, abort, later and similar). Curly apostrophes count as straight ones.
 * There is no prefix or fuzzy matching, and a negative word is never mapped.
 */
export function matchChoice(typed: string, labels: string[]): string | undefined {
  const t = clean(typed);
  if (t === "") return undefined;
  const full = labels.filter((l) => clean(l) === t);
  if (full.length > 0) return full.length === 1 ? full[0] : undefined;
  const bare = labels.filter((l) => clean(l.replace(RECOMMENDED, "")) === t);
  if (bare.length > 0) return bare.length === 1 ? bare[0] : undefined;
  if (!labels.some((l) => /\d/.test(l))) {
    const index = /^(?:option\s+|#)(\d{1,3})$|^(\d{1,3})$/.exec(t);
    const n = index ? Number(index[1] ?? index[2]) : undefined;
    if (n !== undefined) return labels[n - 1];
  }
  if (YES.has(t)) {
    const recommended = labels.filter((l) => /\(\s*recommended\s*\)/i.test(l));
    if (recommended.length !== 1) return undefined;
    const pick = recommended[0]!;
    if (labels.some((l) => l !== pick && hasWord(clean(l), t))) return undefined;
    const body = clean(pick.replace(RECOMMENDED, ""));
    if (NEGATIVE.some((w) => hasWord(body, w))) return undefined;
    return pick;
  }
  return undefined;
}

function kimiValue(typed: string, q: QuestionMap): string | undefined {
  if (q.choices.has(typed)) return q.choices.get(typed);
  const label = matchChoice(typed, [...q.choices.keys()]);
  return label === undefined ? undefined : q.choices.get(label);
}

/** A typed multi-select answer: the whole text as one option, else comma parts that all match. Otherwise undefined. */
function kimiParts(typed: string, q: QuestionMap): string[] | undefined {
  const whole = kimiValue(typed, q);
  if (whole !== undefined) return [whole];
  const parts = typed.split(",").map((x) => x.trim());
  if (parts.length < 2 || parts.some((x) => x === "")) return undefined;
  const values = parts.map((x) => kimiValue(x, q));
  return values.every((v): v is string => v !== undefined) ? [...new Set(values)] : undefined;
}

/**
 * The client's answer to a rewritten Kimi form: each field gets a declared label (a multi-select: a list of them). Typed
 * text that names no option is passed unchanged, because nothing else can be sent; Kimi then reports a dismissed
 * question. `onUnmatched` is told the field id for each such text (never the text). `onClosed` is told the action
 * (for example `cancel` or `decline`) when the form closes without an answer, so the log shows why Kimi got none.
 */
export function fromKimiAnswer(result: Json, map: FormMap, onUnmatched?: (id: string) => void, onClosed?: (action: string) => void): Json {
  if (result.action !== "accept") {
    const action = typeof result.action === "string" && /^[a-z_-]{1,32}$/i.test(result.action) ? result.action : "unknown";
    onClosed?.(action);
    return result;
  }
  const content = obj(result.content);
  if (!content) return result;
  const out: Json = {};
  for (const [qid, q] of map) {
    const picked = content[qid];
    if (q.kimi === "multi") {
      // T3 0.1.7 shows the field as a string with `enum` (one pick, or typed text) and answers with one string.
      if (typeof picked === "string" && picked.trim() !== "") {
        const parts = kimiParts(picked, q);
        if (parts) out[qid] = parts;
        else {
          onUnmatched?.(qid);
          out[qid] = picked;
        }
        continue;
      }
      if (!Array.isArray(picked)) continue;
      const values = picked.flatMap((p) => {
        if (typeof p !== "string" || p.trim() === "") return [];
        const v = kimiValue(p, q);
        if (v === undefined) onUnmatched?.(qid);
        return [v ?? p];
      });
      if (values.length > 0) out[qid] = [...new Set(values)];
      continue;
    }
    if (typeof picked !== "string" || picked.trim() === "") continue;
    const v = kimiValue(picked, q);
    if (v === undefined) onUnmatched?.(qid);
    out[qid] = v ?? picked;
  }
  return { ...result, content: out };
}
