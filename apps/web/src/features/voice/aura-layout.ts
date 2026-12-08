export interface AuraSlotLayout {
  x: number;
  y: number;
  baseRadius: number;
  maxSafeRadius: number;
}

/**
 * Compute balanced, non-overlapping orb centres and bounded radii for 1..N agents
 * inside a canvas of dimensions (width, height).
 *
 * - 1 agent: single centred orb.
 * - 2 agents: horizontal pair across the stage.
 * - 3 agents: balanced triangle (apex top, two lower peers).
 * - 4+ agents: balanced constellation ring.
 */
export function computeAuraLayout(
  count: number,
  width: number,
  height: number,
): AuraSlotLayout[] {
  const safeCount = Math.max(1, Math.floor(count));
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const cx = w * 0.5;
  const cy = h < 680 ? h * 0.42 : h * 0.44;

  if (safeCount === 1) {
    const maxSafeRadius = Math.min(cx, w - cx, cy, h - cy) * 0.94;
    const baseRadius = Math.min(Math.min(w, h) * 0.165, maxSafeRadius * 0.42, 130);
    return [{ x: cx, y: cy, baseRadius, maxSafeRadius }];
  }

  // Reserve space for the top status HUD and bottom caption + roster/control dock.
  const topInset = Math.min(h * 0.2, 132);
  const bottomInset = Math.min(h * 0.31, 224);
  const stageTop = topInset;
  const stageBottom = Math.max(stageTop + 80, h - bottomInset);
  const stageCenterY = (stageTop + stageBottom) * 0.5;
  const usableHalfW = Math.max(48, w * 0.5 - 36);
  const usableHalfH = Math.max(44, (stageBottom - stageTop) * 0.5);

  const rawPoints: Array<{ x: number; y: number }> = [];

  if (safeCount === 2) {
    const dx = Math.min(usableHalfW * 0.54, Math.max(60, Math.min(w, h) * 0.25));
    rawPoints.push(
      { x: cx - dx, y: stageCenterY },
      { x: cx + dx, y: stageCenterY },
    );
  } else if (safeCount === 3) {
    const rx = Math.min(usableHalfW * 0.56, Math.max(66, w * 0.23));
    const ry = Math.min(usableHalfH * 0.56, Math.max(48, (stageBottom - stageTop) * 0.26));
    const angles = [-Math.PI / 2, Math.PI / 6, (5 * Math.PI) / 6];
    for (const angle of angles) {
      rawPoints.push({
        x: cx + Math.cos(angle) * rx,
        y: stageCenterY + Math.sin(angle) * ry,
      });
    }
  } else {
    const rx = Math.min(usableHalfW * 0.62, Math.max(76, w * 0.27));
    const ry = Math.min(usableHalfH * 0.6, Math.max(56, (stageBottom - stageTop) * 0.3));
    for (let i = 0; i < safeCount; i++) {
      const angle = -Math.PI / 2 + (i / safeCount) * Math.PI * 2;
      rawPoints.push({
        x: cx + Math.cos(angle) * rx,
        y: stageCenterY + Math.sin(angle) * ry,
      });
    }
  }

  let minPairDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rawPoints.length; i++) {
    for (let j = i + 1; j < rawPoints.length; j++) {
      const dx = rawPoints[i].x - rawPoints[j].x;
      const dy = rawPoints[i].y - rawPoints[j].y;
      const dist = Math.hypot(dx, dy);
      if (dist < minPairDist) minPairDist = dist;
    }
  }

  const maxCap = safeCount === 2 ? 78 : safeCount === 3 ? 66 : 54;
  return rawPoints.map((pt) => {
    const edgeDist = Math.min(pt.x, w - pt.x, pt.y, h - pt.y);
    const maxSafeRadius = Math.max(24, Math.min(edgeDist * 0.92, minPairDist * 0.58));
    const baseRadius = Math.max(
      18,
      Math.min(maxCap, minPairDist * 0.28, maxSafeRadius * 0.52, Math.min(w, h) * 0.11),
    );
    return {
      x: pt.x,
      y: pt.y,
      baseRadius,
      maxSafeRadius,
    };
  });
}
