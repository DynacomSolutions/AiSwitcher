/**
 * Strict validator and sanitizer for declarative A2UI / AG-UI surfaces emitted
 * by voice agents via the `render_ui` tool.
 *
 * Security invariants:
 * - Only allows the explicit declarative component catalog:
 *   `card`, `text`, `metrics`, `table`, `checklist`, `code`, `actions`, `links`, `images`.
 * - Rejects raw HTML/script/event-handler/javascript: payloads in all strings.
 * - Enforces strict payload byte size, nesting depth, and item count ceilings.
 * - Validates link and image URLs strictly as public HTTP(S) / HTTPS URLs.
 * - Never renders HTML via `dangerouslySetInnerHTML`.
 */

export const A2UI_MAX_PAYLOAD_BYTES = 32_768;
export const A2UI_MAX_DEPTH = 4;
export const A2UI_MAX_COMPONENTS = 40;
export const A2UI_MAX_TEXT_CHARS = 4_000;
export const A2UI_MAX_CODE_CHARS = 12_000;
export const A2UI_MAX_LABEL_CHARS = 240;
export const A2UI_MAX_URL_CHARS = 2_048;
export const A2UI_MAX_TABLE_COLS = 12;
export const A2UI_MAX_TABLE_ROWS = 50;
export const A2UI_MAX_LIST_ITEMS = 20;
export const RESERVED_TOOL_ACCESS_SURFACE_PREFIX = "tool-access-";
export const RESERVED_TOOL_ACCESS_ACTION_PREFIX = "tool_access:";

export type A2UITextTone = "default" | "muted" | "accent" | "warning";
export type A2UIActionVariant = "primary" | "secondary" | "ghost" | "danger";

export interface A2UITextComponent {
  type: "text";
  content: string;
  tone?: A2UITextTone;
}

export interface A2UIMetricItem {
  label: string;
  value: string;
  delta?: string;
}

export interface A2UIMetricsComponent {
  type: "metrics";
  items: A2UIMetricItem[];
}

export interface A2UITableComponent {
  type: "table";
  columns: string[];
  rows: string[][];
}

export interface A2UIChecklistItem {
  id?: string;
  label: string;
  checked: boolean;
}

export interface A2UIChecklistComponent {
  type: "checklist";
  items: A2UIChecklistItem[];
}

export interface A2UICodeComponent {
  type: "code";
  language?: string;
  code: string;
}

export interface A2UIActionItem {
  id: string;
  label: string;
  variant?: A2UIActionVariant;
  disabled?: boolean;
}

export interface A2UIActionsComponent {
  type: "actions";
  items: A2UIActionItem[];
}

export interface A2UILinkItem {
  label: string;
  url: string;
  description?: string;
}

export interface A2UILinksComponent {
  type: "links";
  items: A2UILinkItem[];
}

export interface A2UIImageItem {
  url: string;
  alt: string;
  caption?: string;
  sourceUrl?: string;
}

export interface A2UIImagesComponent {
  type: "images";
  items: A2UIImageItem[];
}

export interface A2UICardComponent {
  type: "card";
  title: string;
  subtitle?: string;
  children: A2UIComponent[];
}

export type A2UIComponent =
  | A2UICardComponent
  | A2UITextComponent
  | A2UIMetricsComponent
  | A2UITableComponent
  | A2UIChecklistComponent
  | A2UICodeComponent
  | A2UIActionsComponent
  | A2UILinksComponent
  | A2UIImagesComponent;

export interface A2UISurface {
  surfaceId: string;
  title?: string;
  components: A2UIComponent[];
}

export interface A2UIUserActionEvent {
  type: "a2ui.user_action";
  surfaceId: string;
  actionId: string;
  label: string;
  agentId?: string;
  timestamp: string;
}

export type A2UIValidationResult =
  | { ok: true; surface: A2UISurface }
  | { ok: false; error: string };

const UNSAFE_HTML_PATTERNS: readonly RegExp[] = [
  /<\s*script\b/i,
  /<\s*\/\s*script\s*>/i,
  /<\s*iframe\b/i,
  /<\s*object\b/i,
  /<\s*embed\b/i,
  /<\s*svg\b/i,
  /<\s*img\b[^>]*>/i,
  /<\s*style\b/i,
  /<\s*link\b[^>]*>/i,
  /<\s*[a-z][a-z0-9-]*\b[^>]*\bon[a-z]+\s*=/i,
  /\bjavascript\s*:/i,
  /\bvbscript\s*:/i,
  /\bdata\s*:\s*text\/html/i,
  /\bdangerouslySetInnerHTML\b/,
];

const VALID_TEXT_TONES = new Set<A2UITextTone>(["default", "muted", "accent", "warning"]);
const VALID_ACTION_VARIANTS = new Set<A2UIActionVariant>(["primary", "secondary", "ghost", "danger"]);

const BLOCKED_URL_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".cluster.local",
  ".svc.cluster.local",
  ".localdomain",
  ".lan",
  ".home",
  ".corp",
];

export function sanitizePublicA2UIUrl(
  raw: unknown,
  opts: { requireHttps: boolean },
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > A2UI_MAX_URL_CHARS || trimmed.includes("\x00")) return undefined;
  if (containsUnsafeHtmlOrScript(trimmed)) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (opts.requireHttps) {
    if (parsed.protocol !== "https:") return undefined;
  } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined;
  }

  if (parsed.username || parsed.password) return undefined;
  if (
    parsed.port !== "" &&
    !(parsed.protocol === "http:" && parsed.port === "80") &&
    !(parsed.protocol === "https:" && parsed.port === "443")
  ) {
    return undefined;
  }

  const bareHost = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!bareHost || bareHost.includes("..") || /[\s\x00-\x1f\x7f]/.test(bareHost)) return undefined;
  if (bareHost.includes(":") || /^\d+(?:\.\d+)*$/.test(bareHost) || /^0x[0-9a-f]+$/i.test(bareHost)) {
    return undefined;
  }
  if (bareHost === "localhost" || !bareHost.includes(".")) return undefined;
  for (const suffix of BLOCKED_URL_HOST_SUFFIXES) {
    if (bareHost.endsWith(suffix)) return undefined;
  }
  const labels = bareHost.split(".");
  const tld = labels[labels.length - 1] ?? "";
  if (!tld || /^\d+$/.test(tld)) return undefined;

  return parsed.href;
}

function validatePublicUrlField(
  raw: unknown,
  label: string,
  opts: { requireHttps: boolean; required?: boolean },
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim().length === 0)) {
    if (opts.required) {
      return { ok: false, error: `"${label}" is required` };
    }
    return { ok: true, value: "" };
  }
  const safe = sanitizePublicA2UIUrl(raw, { requireHttps: opts.requireHttps });
  if (!safe) {
    return {
      ok: false,
      error: opts.requireHttps
        ? `"${label}" must be a valid public https:// URL`
        : `"${label}" must be a valid public http:// or https:// URL`,
    };
  }
  return { ok: true, value: safe };
}

export type TextLinkSegment =
  | { type: "text"; value: string }
  | { type: "link"; value: string; href: string };

const INLINE_HTTPS_URL_RE = /https:\/\/[^\s<>"'`]+/gi;

function trimTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === "." || ch === "," || ch === "!" || ch === "?" || ch === ";" || ch === ":") {
      end -= 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const open = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const slice = raw.slice(0, end);
      let opens = 0;
      let closes = 0;
      for (let i = 0; i < slice.length; i++) {
        if (slice[i] === open) opens += 1;
        else if (slice[i] === ch) closes += 1;
      }
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

/**
 * Splits plain text into safe text and link segments for inline `https://` URLs.
 * Only valid public `https://` URLs are converted to link segments.
 */
export function splitTextWithLinks(text: string): TextLinkSegment[] {
  if (!text) return [];
  const segments: TextLinkSegment[] = [];
  let cursor = 0;
  INLINE_HTTPS_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null = INLINE_HTTPS_URL_RE.exec(text);
  while (match !== null) {
    const start = match.index;
    const rawMatch = match[0];
    const { url, trailing } = trimTrailingUrlPunctuation(rawMatch);
    const safeHref = sanitizePublicA2UIUrl(url, { requireHttps: true });
    if (safeHref) {
      if (start > cursor) {
        segments.push({ type: "text", value: text.slice(cursor, start) });
      }
      segments.push({ type: "link", value: url, href: safeHref });
      cursor = start + rawMatch.length - trailing.length;
    }
    match = INLINE_HTTPS_URL_RE.exec(text);
  }
  if (cursor < text.length) {
    segments.push({ type: "text", value: text.slice(cursor) });
  }
  return segments;
}

export function containsUnsafeHtmlOrScript(value: string): boolean {
  return UNSAFE_HTML_PATTERNS.some((re) => re.test(value));
}

function validateSafeString(
  raw: unknown,
  label: string,
  opts: { maxLen: number; required?: boolean; allowCode?: boolean },
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    if (opts.required) return { ok: false, error: `"${label}" is required` };
    return { ok: true, value: "" };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `"${label}" must be a string` };
  }
  if (raw.includes("\x00")) {
    return { ok: false, error: `"${label}" contains invalid null bytes` };
  }
  const value = opts.allowCode ? raw : raw.trim();
  if (opts.required && value.trim().length === 0) {
    return { ok: false, error: `"${label}" cannot be empty` };
  }
  if (value.length > opts.maxLen) {
    return { ok: false, error: `"${label}" exceeds maximum length (${opts.maxLen})` };
  }
  if (!opts.allowCode && containsUnsafeHtmlOrScript(value)) {
    return { ok: false, error: `"${label}" rejected: raw HTML or script payloads are not allowed` };
  }
  if (opts.allowCode && /<\s*script\b/i.test(value)) {
    return { ok: false, error: `"${label}" rejected: script tags are not allowed` };
  }
  return { ok: true, value };
}

function validateIdString(raw: unknown, label: string): { ok: true; value: string } | { ok: false; error: string } {
  const res = validateSafeString(raw, label, { maxLen: 128, required: true });
  if (!res.ok) return res;
  if (/[\s/\\?#%]/.test(res.value)) {
    return { ok: false, error: `"${label}" must be a clean identifier` };
  }
  return res;
}

interface WalkState {
  componentCount: number;
}

function validateComponent(
  raw: unknown,
  depth: number,
  state: WalkState,
): { ok: true; component: A2UIComponent } | { ok: false; error: string } {
  if (depth > A2UI_MAX_DEPTH) {
    return { ok: false, error: `A2UI component nesting exceeds maximum depth (${A2UI_MAX_DEPTH})` };
  }
  state.componentCount += 1;
  if (state.componentCount > A2UI_MAX_COMPONENTS) {
    return { ok: false, error: `A2UI surface exceeds maximum component count (${A2UI_MAX_COMPONENTS})` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "A2UI component must be an object" };
  }
  const obj = raw as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== "string") {
    return { ok: false, error: 'A2UI component requires a string "type"' };
  }

  switch (type) {
    case "text": {
      const contentRes = validateSafeString(obj.content ?? obj.text, "text.content", {
        maxLen: A2UI_MAX_TEXT_CHARS,
        required: true,
      });
      if (!contentRes.ok) return contentRes;
      const tone =
        typeof obj.tone === "string" && VALID_TEXT_TONES.has(obj.tone as A2UITextTone)
          ? (obj.tone as A2UITextTone)
          : undefined;
      return {
        ok: true,
        component: {
          type: "text",
          content: contentRes.value,
          ...(tone ? { tone } : {}),
        },
      };
    }

    case "metrics": {
      if (!Array.isArray(obj.items) || obj.items.length === 0) {
        return { ok: false, error: 'metrics component requires a non-empty "items" array' };
      }
      if (obj.items.length > A2UI_MAX_LIST_ITEMS) {
        return { ok: false, error: `metrics items exceed maximum (${A2UI_MAX_LIST_ITEMS})` };
      }
      const items: A2UIMetricItem[] = [];
      for (const rawItem of obj.items) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return { ok: false, error: "metrics item must be an object" };
        }
        const rec = rawItem as Record<string, unknown>;
        const labelRes = validateSafeString(rec.label, "metrics.item.label", {
          maxLen: A2UI_MAX_LABEL_CHARS,
          required: true,
        });
        if (!labelRes.ok) return labelRes;
        const valRaw =
          typeof rec.value === "number" || typeof rec.value === "boolean"
            ? String(rec.value)
            : rec.value;
        const valRes = validateSafeString(valRaw, "metrics.item.value", {
          maxLen: A2UI_MAX_LABEL_CHARS,
          required: true,
        });
        if (!valRes.ok) return valRes;
        const deltaRes = validateSafeString(rec.delta, "metrics.item.delta", {
          maxLen: 80,
          required: false,
        });
        if (!deltaRes.ok) return deltaRes;
        items.push({
          label: labelRes.value,
          value: valRes.value,
          ...(deltaRes.value ? { delta: deltaRes.value } : {}),
        });
      }
      return { ok: true, component: { type: "metrics", items } };
    }

    case "table": {
      if (!Array.isArray(obj.columns) || obj.columns.length === 0) {
        return { ok: false, error: 'table component requires a non-empty "columns" array' };
      }
      if (obj.columns.length > A2UI_MAX_TABLE_COLS) {
        return { ok: false, error: `table columns exceed maximum (${A2UI_MAX_TABLE_COLS})` };
      }
      const columns: string[] = [];
      for (const col of obj.columns) {
        const colRes = validateSafeString(col, "table.column", {
          maxLen: A2UI_MAX_LABEL_CHARS,
          required: true,
        });
        if (!colRes.ok) return colRes;
        columns.push(colRes.value);
      }
      if (!Array.isArray(obj.rows)) {
        return { ok: false, error: 'table component requires a "rows" array' };
      }
      if (obj.rows.length > A2UI_MAX_TABLE_ROWS) {
        return { ok: false, error: `table rows exceed maximum (${A2UI_MAX_TABLE_ROWS})` };
      }
      const rows: string[][] = [];
      for (const rawRow of obj.rows) {
        if (!Array.isArray(rawRow)) {
          return { ok: false, error: "each table row must be an array" };
        }
        const cells: string[] = [];
        for (let i = 0; i < columns.length; i++) {
          const rawCell = rawRow[i];
          const normalized =
            rawCell === undefined || rawCell === null
              ? ""
              : typeof rawCell === "number" || typeof rawCell === "boolean"
                ? String(rawCell)
                : rawCell;
          const cellRes = validateSafeString(normalized, "table.cell", {
            maxLen: A2UI_MAX_LABEL_CHARS,
            required: false,
          });
          if (!cellRes.ok) return cellRes;
          cells.push(cellRes.value);
        }
        rows.push(cells);
      }
      return { ok: true, component: { type: "table", columns, rows } };
    }

    case "checklist": {
      if (!Array.isArray(obj.items) || obj.items.length === 0) {
        return { ok: false, error: 'checklist component requires a non-empty "items" array' };
      }
      if (obj.items.length > A2UI_MAX_LIST_ITEMS) {
        return { ok: false, error: `checklist items exceed maximum (${A2UI_MAX_LIST_ITEMS})` };
      }
      const items: A2UIChecklistItem[] = [];
      for (const rawItem of obj.items) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return { ok: false, error: "checklist item must be an object" };
        }
        const rec = rawItem as Record<string, unknown>;
        const labelRes = validateSafeString(rec.label, "checklist.item.label", {
          maxLen: A2UI_MAX_LABEL_CHARS,
          required: true,
        });
        if (!labelRes.ok) return labelRes;
        let id: string | undefined;
        if (rec.id !== undefined && rec.id !== null && String(rec.id).trim().length > 0) {
          const idRes = validateIdString(rec.id, "checklist.item.id");
          if (!idRes.ok) return idRes;
          id = idRes.value;
        }
        items.push({
          ...(id ? { id } : {}),
          label: labelRes.value,
          checked: Boolean(rec.checked),
        });
      }
      return { ok: true, component: { type: "checklist", items } };
    }

    case "code": {
      const codeRes = validateSafeString(obj.code, "code.code", {
        maxLen: A2UI_MAX_CODE_CHARS,
        required: true,
        allowCode: true,
      });
      if (!codeRes.ok) return codeRes;
      const langRes = validateSafeString(obj.language, "code.language", {
        maxLen: 40,
        required: false,
      });
      if (!langRes.ok) return langRes;
      const language = langRes.value ? langRes.value.replace(/[^a-zA-Z0-9_+-]/g, "") : undefined;
      return {
        ok: true,
        component: {
          type: "code",
          ...(language ? { language } : {}),
          code: codeRes.value,
        },
      };
    }

    case "actions": {
      if (!Array.isArray(obj.items) || obj.items.length === 0) {
        return { ok: false, error: 'actions component requires a non-empty "items" array' };
      }
      if (obj.items.length > A2UI_MAX_LIST_ITEMS) {
        return { ok: false, error: `actions items exceed maximum (${A2UI_MAX_LIST_ITEMS})` };
      }
      const items: A2UIActionItem[] = [];
      const seenIds = new Set<string>();
      for (const rawItem of obj.items) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return { ok: false, error: "actions item must be an object" };
        }
        const rec = rawItem as Record<string, unknown>;
        const idRes = validateIdString(rec.id, "actions.item.id");
        if (!idRes.ok) return idRes;
        if (idRes.value.toLowerCase().startsWith(RESERVED_TOOL_ACCESS_ACTION_PREFIX)) {
          return {
            ok: false,
            error: `actions.item.id "${idRes.value}" uses the reserved "${RESERVED_TOOL_ACCESS_ACTION_PREFIX}" prefix`,
          };
        }
        if (seenIds.has(idRes.value)) continue;
        seenIds.add(idRes.value);
        const labelRes = validateSafeString(rec.label, "actions.item.label", {
          maxLen: 80,
          required: true,
        });
        if (!labelRes.ok) return labelRes;
        const variant =
          typeof rec.variant === "string" &&
          VALID_ACTION_VARIANTS.has(rec.variant as A2UIActionVariant)
            ? (rec.variant as A2UIActionVariant)
            : undefined;
        items.push({
          id: idRes.value,
          label: labelRes.value,
          ...(variant ? { variant } : {}),
          ...(rec.disabled === true ? { disabled: true } : {}),
        });
      }
      return { ok: true, component: { type: "actions", items } };
    }

    case "links": {
      if (!Array.isArray(obj.items) || obj.items.length === 0) {
        return { ok: false, error: 'links component requires a non-empty "items" array' };
      }
      if (obj.items.length > A2UI_MAX_LIST_ITEMS) {
        return { ok: false, error: `links items exceed maximum (${A2UI_MAX_LIST_ITEMS})` };
      }
      const items: A2UILinkItem[] = [];
      for (const rawItem of obj.items) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return { ok: false, error: "links item must be an object" };
        }
        const rec = rawItem as Record<string, unknown>;
        const labelRes = validateSafeString(rec.label ?? rec.title, "links.item.label", {
          maxLen: A2UI_MAX_LABEL_CHARS,
          required: true,
        });
        if (!labelRes.ok) return labelRes;
        const urlRes = validatePublicUrlField(rec.url, "links.item.url", {
          requireHttps: false,
          required: true,
        });
        if (!urlRes.ok) return urlRes;
        const descRes = validateSafeString(rec.description, "links.item.description", {
          maxLen: A2UI_MAX_LABEL_CHARS,
          required: false,
        });
        if (!descRes.ok) return descRes;
        items.push({
          label: labelRes.value,
          url: urlRes.value,
          ...(descRes.value ? { description: descRes.value } : {}),
        });
      }
      return { ok: true, component: { type: "links", items } };
    }

    case "images": {
      if (!Array.isArray(obj.items) || obj.items.length === 0) {
        return { ok: false, error: 'images component requires a non-empty "items" array' };
      }
      if (obj.items.length > A2UI_MAX_LIST_ITEMS) {
        return { ok: false, error: `images items exceed maximum (${A2UI_MAX_LIST_ITEMS})` };
      }
      const items: A2UIImageItem[] = [];
      for (const rawItem of obj.items) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
          return { ok: false, error: "images item must be an object" };
        }
        const rec = rawItem as Record<string, unknown>;
        const urlRes = validatePublicUrlField(rec.url, "images.item.url", {
          requireHttps: true,
          required: true,
        });
        if (!urlRes.ok) return urlRes;
        const altRes = validateSafeString(rec.alt, "images.item.alt", {
          maxLen: A2UI_MAX_LABEL_CHARS,
          required: true,
        });
        if (!altRes.ok) return altRes;
        const captionRes = validateSafeString(rec.caption, "images.item.caption", {
          maxLen: A2UI_MAX_LABEL_CHARS,
          required: false,
        });
        if (!captionRes.ok) return captionRes;
        const sourceUrlRes = validatePublicUrlField(rec.sourceUrl, "images.item.sourceUrl", {
          requireHttps: false,
          required: false,
        });
        if (!sourceUrlRes.ok) return sourceUrlRes;
        items.push({
          url: urlRes.value,
          alt: altRes.value,
          ...(captionRes.value ? { caption: captionRes.value } : {}),
          ...(sourceUrlRes.value ? { sourceUrl: sourceUrlRes.value } : {}),
        });
      }
      return { ok: true, component: { type: "images", items } };
    }

    case "card": {
      const titleRes = validateSafeString(obj.title, "card.title", {
        maxLen: A2UI_MAX_LABEL_CHARS,
        required: true,
      });
      if (!titleRes.ok) return titleRes;
      const subtitleRes = validateSafeString(obj.subtitle, "card.subtitle", {
        maxLen: A2UI_MAX_LABEL_CHARS,
        required: false,
      });
      if (!subtitleRes.ok) return subtitleRes;
      const rawChildren = Array.isArray(obj.children) ? obj.children : [];
      const children: A2UIComponent[] = [];
      for (const child of rawChildren) {
        const childRes = validateComponent(child, depth + 1, state);
        if (!childRes.ok) return childRes;
        children.push(childRes.component);
      }
      return {
        ok: true,
        component: {
          type: "card",
          title: titleRes.value,
          ...(subtitleRes.value ? { subtitle: subtitleRes.value } : {}),
          children,
        },
      };
    }

    default:
      return { ok: false, error: `Unsupported A2UI component type "${type}"` };
  }
}

export function validateA2UISurface(raw: unknown): A2UIValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "A2UI surface payload must be a JSON object" };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { ok: false, error: "A2UI surface payload must be serializable JSON" };
  }
  const byteLength = new TextEncoder().encode(serialized).length;
  if (byteLength > A2UI_MAX_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `A2UI surface payload exceeds ${A2UI_MAX_PAYLOAD_BYTES} bytes (${byteLength})`,
    };
  }

  const obj = raw as Record<string, unknown>;
  const rawSurfaceId =
    typeof obj.surfaceId === "string" && obj.surfaceId.trim().length > 0
      ? obj.surfaceId
      : typeof obj.id === "string" && obj.id.trim().length > 0
        ? obj.id
        : `surface-${Date.now().toString(36)}`;
  const surfaceIdRes = validateIdString(rawSurfaceId, "surfaceId");
  if (!surfaceIdRes.ok) return surfaceIdRes;
  if (surfaceIdRes.value.toLowerCase().startsWith(RESERVED_TOOL_ACCESS_SURFACE_PREFIX)) {
    return {
      ok: false,
      error: `surfaceId "${surfaceIdRes.value}" uses the reserved "${RESERVED_TOOL_ACCESS_SURFACE_PREFIX}" prefix`,
    };
  }

  const titleRes = validateSafeString(obj.title, "title", {
    maxLen: A2UI_MAX_LABEL_CHARS,
    required: false,
  });
  if (!titleRes.ok) return titleRes;

  const state: WalkState = { componentCount: 0 };
  let rawComponents: unknown[];
  if (Array.isArray(obj.components)) {
    rawComponents = obj.components;
  } else if (typeof obj.type === "string") {
    rawComponents = [obj];
  } else {
    return { ok: false, error: 'A2UI payload must include a "components" array or a root component "type"' };
  }

  if (rawComponents.length === 0) {
    return { ok: false, error: 'A2UI "components" array cannot be empty' };
  }

  const components: A2UIComponent[] = [];
  for (const item of rawComponents) {
    const res = validateComponent(item, 1, state);
    if (!res.ok) return res;
    components.push(res.component);
  }

  return {
    ok: true,
    surface: {
      surfaceId: surfaceIdRes.value,
      ...(titleRes.value ? { title: titleRes.value } : {}),
      components,
    },
  };
}

export function formatA2UIUserActionMessage(event: A2UIUserActionEvent): string {
  return `[AG-UI User Action | surface: ${event.surfaceId} | actionId: ${event.actionId}]: User clicked "${event.label}"`;
}
