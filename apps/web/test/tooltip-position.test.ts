import { describe, expect, test } from "bun:test";
import { placeTooltip, TOOLTIP_GAP, TOOLTIP_MARGIN } from "../src/lib/tooltip-position.ts";

const VIEWPORT = { width: 450, height: 800 };
const BOX = { width: 160, height: 120 };

describe("placeTooltip", () => {
  test("centres above the pointer when there is room", () => {
    expect(placeTooltip({ x: 200, y: 400 }, BOX, VIEWPORT)).toEqual({ left: 120, top: 400 - 120 - TOOLTIP_GAP });
  });

  test("stays inside the right edge", () => {
    const { left } = placeTooltip({ x: 440, y: 400 }, BOX, VIEWPORT);
    expect(left + BOX.width).toBe(VIEWPORT.width - TOOLTIP_MARGIN);
  });

  test("stays inside the left edge", () => {
    expect(placeTooltip({ x: 4, y: 400 }, BOX, VIEWPORT).left).toBe(TOOLTIP_MARGIN);
  });

  test("flips below the pointer when there is no room above", () => {
    expect(placeTooltip({ x: 200, y: 60 }, BOX, VIEWPORT).top).toBe(60 + TOOLTIP_GAP);
  });

  test("never leaves the bottom edge", () => {
    const { top } = placeTooltip({ x: 200, y: 60 }, BOX, { width: 450, height: 150 });
    expect(top).toBe(150 - BOX.height - TOOLTIP_MARGIN);
  });

  test("a tooltip wider than the viewport keeps its left edge visible", () => {
    expect(placeTooltip({ x: 100, y: 400 }, { width: 600, height: 50 }, VIEWPORT).left).toBe(TOOLTIP_MARGIN);
  });
});
