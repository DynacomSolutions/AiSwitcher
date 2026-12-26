/** Pure geometry for the 3-ring node-first sunburst. No React imports. */

export interface SunburstChild {
  key: string;
  label: string;
  value: number;
  detail?: string;
}

export interface SunburstCategory {
  key: string;
  label: string;
  value: number;
  detail?: string;
  children?: SunburstChild[];
}

export interface SunburstNode {
  key: string;
  label: string;
  capacity: number;
  used: number;
  categories: SunburstCategory[];
}

export interface SunburstData {
  capacity: number;
  categories: SunburstCategory[];
  nodes?: SunburstNode[];
}

export type NodeArcKind = "node" | "category" | "child" | "free";

export interface NodeArcShape {
  kind: NodeArcKind;
  key: string;
  label: string;
  value: number;
  nodeKey: string;
  nodeLabel: string;
  categoryKey: string;
  categoryLabel: string;
  detail?: string;
  /** Radians from 12 o'clock, clockwise. */
  start: number;
  end: number;
  inner: number;
  outer: number;
}

export const TAU = 2 * Math.PI;
/** Drawing viewBox units, matching Headlamp's NodeSunburstChart proportions. */
export const RADIUS = 96;
export const VIEW = RADIUS * 2 + 8;

/** Centre hole radius ratio (50% so the total and label fit comfortably). */
export const CENTRE = 0.5;
/** Ring boundaries as fractions of `RADIUS`. */
export const NODE_RING_END = 0.66;
export const CATEGORY_RING_END = 0.83;
/** Gap between adjacent rings, in viewBox units. */
export const RING_GAP = 2;
/** Minimum angle of a node arc (~19 degrees) so small pools stay visible and labelled. */
export const MIN_NODE_ANGLE = 0.34;

const positive = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

/** Key for a node's unused free capacity slice. */
export const freeKey = (nodeKey: string): string => `${nodeKey}/~free`;

/** Size of a node wedge: capacity or used, whichever is larger. */
export const nodeSpan = (n: Pick<SunburstNode, "capacity" | "used">): number =>
  Math.max(positive(n.capacity), positive(n.used));

/** Format a fraction as a percentage string (`<0.1%`, `4.2%`, `42%`). */
export const percent = (share: number): string => {
  const p = share * 100;
  if (p > 0 && p < 0.1) return "<0.1%";
  return `${p.toFixed(p >= 10 ? 0 : 1)}%`;
};

/** Clip text to at most `max` characters with an ellipsis. */
export const clip = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;

/**
 * Angles for each node in radians, summing to TAU. Small nodes are raised to at least
 * `MIN_NODE_ANGLE` (shrunk proportionally when there are many nodes) while larger nodes
 * scale down proportionally to make room.
 */
export function nodeAngles(spans: number[]): number[] {
  const total = spans.reduce((s, v) => s + positive(v), 0);
  if (spans.length === 0 || total <= 0) return spans.map(() => 0);
  const floor = Math.min(MIN_NODE_ANGLE, TAU / (2 * spans.length));
  const small = new Set<number>();
  let angles = spans.map((v) => (positive(v) / total) * TAU);
  for (let pass = 0; pass <= spans.length; pass++) {
    const room = TAU - small.size * floor;
    const big = spans.reduce((s, v, i) => (small.has(i) ? s : s + positive(v)), 0);
    angles = spans.map((v, i) => (small.has(i) ? floor : big > 0 ? (positive(v) / big) * room : 0));
    const next = angles.findIndex((a, i) => !small.has(i) && a < floor);
    if (next < 0) break;
    small.add(next);
  }
  return angles;
}

/** Layout all arcs of a 3-ring node-first sunburst (`node` -> `category` -> `child`). */
export function layoutNodeArcs(nodes: ReadonlyArray<SunburstNode>, radius: number): NodeArcShape[] {
  const all = nodes.map((n) => ({ ...n, span: nodeSpan(n) }));
  const scale = all.reduce((s, n) => s + n.span, 0);
  if (scale <= 0) return [];
  const angles = nodeAngles(all.map((n) => n.span));
  const centre = radius * CENTRE;
  const nodeEnd = radius * NODE_RING_END;
  const catEnd = radius * CATEGORY_RING_END;
  const arcs: NodeArcShape[] = [];
  let at = 0;
  for (const [ni, node] of all.entries()) {
    const angle = angles[ni]!;
    const start = at;
    const end = start + angle;
    const unit = node.span > 0 ? angle / node.span : 0;
    arcs.push({
      kind: "node",
      key: node.key,
      label: node.label,
      value: positive(node.used),
      nodeKey: node.key,
      nodeLabel: node.label,
      categoryKey: "",
      categoryLabel: "",
      start,
      end,
      inner: centre,
      outer: nodeEnd - RING_GAP / 2,
    });
    const cats = node.categories
      .map((c) => ({ ...c, value: positive(c.value) }))
      .filter((c) => c.value > 0);
    const catTotal = cats.reduce((s, c) => s + c.value, 0);
    const free = Math.max(0, node.span - positive(node.used));
    const room = node.span - free;
    const fitCats = catTotal > room && catTotal > 0 ? room / catTotal : 1;
    let cat = start;
    for (const c of cats) {
      const cend = cat + c.value * fitCats * unit;
      arcs.push({
        kind: "category",
        key: c.key,
        label: c.label,
        value: c.value,
        nodeKey: node.key,
        nodeLabel: node.label,
        categoryKey: c.key,
        categoryLabel: c.label,
        detail: c.detail,
        start: cat,
        end: cend,
        inner: nodeEnd + RING_GAP / 2,
        outer: catEnd - RING_GAP / 2,
      });
      const kids = (c.children ?? [])
        .map((k) => ({ ...k, value: positive(k.value) }))
        .filter((k) => k.value > 0);
      const kidTotal = kids.reduce((s, k) => s + k.value, 0);
      const fitKids = kidTotal > c.value ? c.value / kidTotal : 1;
      let kat = cat;
      for (const k of kids) {
        const kend = kat + k.value * fitKids * unit;
        arcs.push({
          kind: "child",
          key: k.key,
          label: k.label,
          value: k.value,
          nodeKey: node.key,
          nodeLabel: node.label,
          categoryKey: c.key,
          categoryLabel: c.label,
          detail: k.detail,
          start: kat,
          end: kend,
          inner: catEnd + RING_GAP / 2,
          outer: radius,
        });
        kat = kend;
      }
      cat = cend;
    }
    if (free > 0) {
      arcs.push({
        kind: "free",
        key: freeKey(node.key),
        label: "Free",
        value: free,
        nodeKey: node.key,
        nodeLabel: node.label,
        categoryKey: "",
        categoryLabel: "",
        start: end - free * unit,
        end,
        inner: nodeEnd + RING_GAP / 2,
        outer: radius,
      });
    }
    at = end;
  }
  return arcs;
}

const pt = (r: number, angle: number): [number, number] => [r * Math.sin(angle), -r * Math.cos(angle)];
const fmt = (n: number): string => (Math.abs(n) < 1e-9 ? "0" : n.toFixed(3).replace(/\.?0+$/, ""));

/** SVG path of an annular sector centred at (0, 0). Full circles draw as two semicircles. */
export function arcPath(inner: number, outer: number, start: number, end: number): string {
  const span = end - start;
  if (!(span > 0) || !(outer > inner)) return "";
  if (span >= TAU - 1e-6) {
    const ring = (r: number, sweep: 0 | 1) =>
      `M 0 ${fmt(-r)} A ${fmt(r)} ${fmt(r)} 0 1 ${sweep} 0 ${fmt(r)} A ${fmt(r)} ${fmt(r)} 0 1 ${sweep} 0 ${fmt(-r)} Z`;
    return `${ring(outer, 1)} ${inner > 0 ? ring(inner, 0) : ""}`.trim();
  }
  const large = span > Math.PI ? 1 : 0;
  const [ox0, oy0] = pt(outer, start);
  const [ox1, oy1] = pt(outer, end);
  const [ix1, iy1] = pt(inner, end);
  const [ix0, iy0] = pt(inner, start);
  return (
    `M ${fmt(ox0)} ${fmt(oy0)} A ${fmt(outer)} ${fmt(outer)} 0 ${large} 1 ${fmt(ox1)} ${fmt(oy1)} ` +
    `L ${fmt(ix1)} ${fmt(iy1)} A ${fmt(inner)} ${fmt(inner)} 0 ${large} 0 ${fmt(ix0)} ${fmt(iy0)} Z`
  );
}

/** Font size that keeps centre text inside the inner hole chord with padding. */
export function fitCentreText(
  text: string,
  base: number,
  lineY: number,
  radius: number,
  bold = false
): number {
  const limit = Math.max(0, radius * CENTRE - 3);
  const y = Math.abs(lineY);
  if (limit <= y) return Math.min(base, 3);
  const glyph = bold ? 0.7 : 0.62;
  const chars = Math.max(1, text.length);
  const a = (chars * glyph) / 2;
  const b = 0.5;
  const denom = a * a + b * b;
  const disc = denom * limit * limit - a * a * y * y;
  const maxFont = (Math.sqrt(Math.max(0, disc)) - b * y) / denom;
  return Math.min(base, Math.max(3, maxFont));
}

/** Whether a square icon of `size` viewBox units fits inside an arc wedge. */
export function iconFitsArc(arc: Pick<NodeArcShape, "inner" | "outer" | "start" | "end">, size: number): boolean {
  const midR = (arc.inner + arc.outer) / 2;
  const radialRoom = arc.outer - arc.inner;
  const arcRoom = (arc.end - arc.start) * midR;
  return radialRoom >= size + 2 && arcRoom >= size + 3;
}

export interface ArcLabelLayout {
  x: number;
  y: number;
  rotate: number;
  text: string;
}

/**
 * Compute tangent-rotated label placement for Ring 1 (`node`) and Ring 2 (`category`) arcs.
 * Returns `null` when the wedge is too narrow for at least 3 characters.
 */
export function arcLabelLayout(
  arc: Pick<NodeArcShape, "inner" | "outer" | "start" | "end">,
  label: string,
  fontSize: number
): ArcLabelLayout | null {
  const trimmed = label.trim();
  if (!trimmed) return null;
  const radialRoom = arc.outer - arc.inner;
  if (radialRoom < fontSize + 2) return null;
  const midR = (arc.inner + arc.outer) / 2;
  const arcLen = (arc.end - arc.start) * midR;
  // Straight tangent text curves away from midR toward arc.outer at its ends.
  // Cap width by both the curved arc length and the chord that keeps all four
  // corners inside arc.outer with 1 unit of margin.
  const safeOuter = arc.outer - 1;
  const topR = midR + fontSize / 2;
  if (safeOuter <= topR) return null;
  const chordLimit = 2 * Math.sqrt(safeOuter * safeOuter - topR * topR);
  const availWidth = Math.min(arcLen - 5, chordLimit - 2);
  const charW = fontSize * 0.64;
  const maxChars = Math.floor(availWidth / charW);
  if (maxChars < 3) return null;
  const text = clip(trimmed, maxChars);
  const mid = (arc.start + arc.end) / 2;
  const [x, y] = pt(midR, mid);
  // Keep text upright around the circle: flip orientation on the bottom half.
  let deg = (mid * 180) / Math.PI;
  if (deg > 90 && deg < 270) deg += 180;
  return { x, y, rotate: deg, text };
}

export interface TooltipClampInput {
  pointer: { x: number; y: number } | null;
  containerWidth: number;
  containerHeight: number;
  tooltipWidth: number;
  tooltipHeight: number;
  margin?: number;
  offset?: number;
}

/**
 * Clamp a floating tooltip inside its container without CSS `translate(-100%)`
 * so it never collapses near the right edge or clips on narrow mobile viewports.
 */
export function clampTooltipPosition({
  pointer,
  containerWidth,
  containerHeight,
  tooltipWidth,
  tooltipHeight,
  margin = 8,
  offset = 14,
}: TooltipClampInput): { left: number; top: number } {
  const maxLeft = Math.max(margin, containerWidth - tooltipWidth - margin);
  const maxTop = Math.max(margin, containerHeight - tooltipHeight - margin);
  if (!pointer) {
    return {
      left: Math.round(Math.min(maxLeft, Math.max(margin, (containerWidth - tooltipWidth) / 2))),
      top: margin,
    };
  }
  let left = pointer.x + offset;
  if (left + tooltipWidth > containerWidth - margin) {
    left = pointer.x - tooltipWidth - offset;
  }
  let top = pointer.y + offset;
  if (top + tooltipHeight > containerHeight - margin) {
    top = pointer.y - tooltipHeight - offset;
  }
  return {
    left: Math.round(Math.min(maxLeft, Math.max(margin, left))),
    top: Math.round(Math.min(maxTop, Math.max(margin, top))),
  };
}
