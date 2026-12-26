/** Pure colour maths for the agents sunburst labels and arcs. No React imports. */
export type Rgb = [number, number, number];

const hex = (n: number): string =>
  Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");

/** Red, green and blue of `#rrggbb` or `hsl(h, s%, l%)`. Black for any other text. */
export function toRgb(colour: string): Rgb {
  const h = /^#([0-9a-f]{6})$/i.exec(colour.trim());
  if (h) {
    const n = parseInt(h[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const m = /^hsl\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*\)$/i.exec(colour.trim());
  if (!m) return [0, 0, 0];
  const hue = Number(m[1]);
  const s = Number(m[2]) / 100;
  const l = Number(m[3]) / 100;
  const a = s * Math.min(l, 1 - l);
  const f = (k: number): number => {
    const t = (k + hue / 30) % 12;
    return 255 * (l - a * Math.max(-1, Math.min(t - 3, 9 - t, 1)));
  };
  return [f(0), f(8), f(4)];
}

/** `colour` mixed with `towards` (`#rrggbb`) by `percent`, returned as `#rrggbb`. */
export function mixColour(colour: string, towards: string, percent: number): string {
  const a = toRgb(colour);
  const b = toRgb(towards);
  const k = percent / 100;
  return `#${[0, 1, 2].map((i) => hex(a[i]! + (b[i]! - a[i]!) * k)).join("")}`;
}

/** Relative luminance of a colour, from 0 (black) to 1 (white). */
export function brightness(colour: string): number {
  const lin = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = toRgb(colour).map(lin);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

const ratio = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

/** WCAG contrast ratio of two colours, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  return ratio(brightness(a), brightness(b));
}

/** Black or white text, whichever has higher WCAG contrast on `colour` (always >= 4.58:1). */
export function inkOn(colour: string): string {
  const l = brightness(colour);
  return ratio(l, 0) >= ratio(l, 1) ? "#000000" : "#ffffff";
}
