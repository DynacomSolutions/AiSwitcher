/** Categorical Okabe-Ito palette for the agents sunburst. No React imports. */
export const LIGHT_PALETTE = [
  "#0072B2",
  "#E69F00",
  "#009E73",
  "#CC79A7",
  "#56B4E9",
  "#D55E00",
  "#6A51A3",
  "#8A6D3B",
];

export const DARK_PALETTE = [
  "#56B4E9",
  "#F5B841",
  "#2FBF9B",
  "#E59BC4",
  "#8FD0F5",
  "#F07F3C",
  "#B39DDB",
  "#C9A66B",
];

export type SunburstMode = "light" | "dark";

const GOLDEN_ANGLE = 137.508;

export function colourAt(index: number, mode: SunburstMode): string {
  const base = mode === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
  if (index < base.length) return base[index]!;
  const n = index - base.length;
  const hue = ((n * GOLDEN_ANGLE + 20) % 360).toFixed(2);
  const lightness = mode === "dark" ? [66, 78, 56][n % 3]! : [42, 56, 34][n % 3]!;
  return `hsl(${hue}, 62%, ${lightness}%)`;
}
