export interface TooltipBox {
  width: number;
  height: number;
}

export interface TooltipViewport {
  width: number;
  height: number;
}

/** Space kept between a tooltip and the viewport edge, in px. */
export const TOOLTIP_MARGIN = 8;
/** Gap between the pointer and the tooltip, in px. */
export const TOOLTIP_GAP = 14;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max));
}

/** Top-left corner of a tooltip (viewport coordinates) that stays inside the
 * viewport. It sits centred above the pointer and flips below it when there is
 * no room above. When the tooltip is wider than the viewport the left edge wins. */
export function placeTooltip(
  pointer: { x: number; y: number },
  box: TooltipBox,
  viewport: TooltipViewport,
): { left: number; top: number } {
  const left = clamp(pointer.x - box.width / 2, TOOLTIP_MARGIN, viewport.width - box.width - TOOLTIP_MARGIN);
  const above = pointer.y - box.height - TOOLTIP_GAP;
  const wanted = above >= TOOLTIP_MARGIN ? above : pointer.y + TOOLTIP_GAP;
  const top = clamp(wanted, TOOLTIP_MARGIN, viewport.height - box.height - TOOLTIP_MARGIN);
  return { left, top };
}
