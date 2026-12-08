export interface AuraSlotLayout {
  x: number;
  y: number;
  baseRadius: number;
  maxSafeRadius: number;
}

export interface AuraSafeBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

export interface AuraOrbMargin {
  padX: number;
  padTop: number;
  padBottom: number;
}

export interface AuraPhysicsBody {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  seed: number;
}

export interface AuraPhysicsAgentInput {
  id: string;
  anchorX: number;
  anchorY: number;
  radius: number;
  maxSafeRadius: number;
  isSpeaker: boolean;
  isFocused: boolean;
  hasLabel: boolean;
}

export interface StepAuraPhysicsParams {
  bodies: AuraPhysicsBody[];
  agents: readonly AuraPhysicsAgentInput[];
  bounds: AuraSafeBounds;
  timeSeconds: number;
  dtSeconds: number;
  reducedMotion: boolean;
}

/**
 * Compute the safe drawable stage box below the top status pill and above the
 * bottom caption + roster + control dock at both mobile and desktop sizes.
 */
export function computeAuraSafeBounds(width: number, height: number): AuraSafeBounds {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const sideInset = Math.min(w * 0.05, 20);
  const topInset = Math.min(h * 0.12, 76);
  const bottomInset = Math.min(h * 0.25, 176);

  const left = sideInset;
  const right = Math.max(left + 1, w - sideInset);
  const top = topInset;
  const bottom = Math.max(top + 1, h - bottomInset);
  const safeW = right - left;
  const safeH = bottom - top;

  return {
    left,
    right,
    top,
    bottom,
    width: safeW,
    height: safeH,
    centerX: left + safeW * 0.5,
    centerY: top + safeH * 0.5,
  };
}

/**
 * Per-orb visual margin inside the safe stage box, accounting for the orb body,
 * luminous outer glow halo, and optional below-orb agent label.
 */
export function computeOrbSafeMargin(radius: number, hasLabel: boolean): AuraOrbMargin {
  const r = Math.max(8, radius);
  return {
    padX: Math.max(r * 1.45, hasLabel ? 42 : 24),
    padTop: r * 1.45,
    padBottom: r * 1.5 + (hasLabel ? 22 : 0),
  };
}

export function clampPointToOrbBounds(
  x: number,
  y: number,
  bounds: AuraSafeBounds,
  margin: AuraOrbMargin,
): { x: number; y: number; clampedX: boolean; clampedY: boolean } {
  const minX = bounds.left + margin.padX;
  const maxX = bounds.right - margin.padX;
  const minY = bounds.top + margin.padTop;
  const maxY = bounds.bottom - margin.padBottom;

  let nextX: number;
  let clampedX = false;
  if (minX >= maxX) {
    nextX = bounds.centerX;
    clampedX = true;
  } else if (x < minX) {
    nextX = minX;
    clampedX = true;
  } else if (x > maxX) {
    nextX = maxX;
    clampedX = true;
  } else {
    nextX = x;
  }

  let nextY: number;
  let clampedY = false;
  if (minY >= maxY) {
    nextY = bounds.centerY;
    clampedY = true;
  } else if (y < minY) {
    nextY = minY;
    clampedY = true;
  } else if (y > maxY) {
    nextY = maxY;
    clampedY = true;
  } else {
    nextY = y;
  }

  return { x: nextX, y: nextY, clampedX, clampedY };
}

export function createAuraPhysicsBody(
  id: string,
  x: number,
  y: number,
  index: number,
): AuraPhysicsBody {
  return {
    id,
    x,
    y,
    vx: 0,
    vy: 0,
    seed: index * 2.399963 + 0.7,
  };
}

/**
 * Advance calm, slow organic floating motion and orb-to-orb interaction physics
 * by `dtSeconds`. Mutates `bodies` in place for zero-allocation 60fps animation.
 *
 * - Reduced motion holds orbs statically at their clamped anchor slots.
 * - Single-agent mode floats slowly and organically around the centre safe zone.
 * - Multi-agent mode combines slow multi-frequency drift, gentle speaker-peer
 *   attraction, soft pairwise repulsion, and cushioned safe-box containment.
 */
export function stepAuraPhysics({
  bodies,
  agents,
  bounds,
  timeSeconds,
  dtSeconds,
  reducedMotion,
}: StepAuraPhysicsParams): void {
  const count = Math.min(bodies.length, agents.length);
  if (count === 0) return;

  const margins = new Array<AuraOrbMargin>(count);
  for (let i = 0; i < count; i++) {
    margins[i] = computeOrbSafeMargin(agents[i].radius, agents[i].hasLabel);
  }

  if (reducedMotion) {
    for (let i = 0; i < count; i++) {
      const clamped = clampPointToOrbBounds(
        agents[i].anchorX,
        agents[i].anchorY,
        bounds,
        margins[i],
      );
      bodies[i].x = clamped.x;
      bodies[i].y = clamped.y;
      bodies[i].vx = 0;
      bodies[i].vy = 0;
    }
    return;
  }

  const dt = Math.max(0, Math.min(0.05, Number.isFinite(dtSeconds) ? dtSeconds : 0));
  if (dt === 0) {
    for (let i = 0; i < count; i++) {
      const clamped = clampPointToOrbBounds(bodies[i].x, bodies[i].y, bounds, margins[i]);
      bodies[i].x = clamped.x;
      bodies[i].y = clamped.y;
    }
    return;
  }

  const t = Number.isFinite(timeSeconds) ? timeSeconds : 0;
  const speakerIndex = agents.findIndex((a) => a.isSpeaker);
  const hasSpeaker = speakerIndex >= 0;

  const ax = new Array<number>(count).fill(0);
  const ay = new Array<number>(count).fill(0);

  // 1. Slow multi-frequency organic wander around each orb's anchor
  const wanderAmpX = count === 1 ? Math.min(bounds.width * 0.16, 86) : Math.min(bounds.width * 0.14, 72);
  const wanderAmpY = count === 1 ? Math.min(bounds.height * 0.14, 54) : Math.min(bounds.height * 0.13, 52);
  const homeSpring = count === 1 ? 0.48 : 0.54;

  for (let i = 0; i < count; i++) {
    const body = bodies[i];
    const agent = agents[i];
    const seed = body.seed;

    // Very slow irrational-ratio harmonics (~30-90s periods) for calm, meditative drift
    const wx =
      Math.sin(t * 0.17 + seed) * 0.55 +
      Math.cos(t * 0.11 + seed * 1.73) * 0.3 +
      Math.sin(t * 0.067 + seed * 2.41) * 0.15;
    const wy =
      Math.cos(t * 0.14 + seed * 1.31) * 0.55 +
      Math.sin(t * 0.093 + seed * 2.17) * 0.3 +
      Math.cos(t * 0.059 + seed * 0.89) * 0.15;

    let baseAnchorX = agent.anchorX;
    let baseAnchorY = agent.anchorY;
    if (count >= 2 && i === speakerIndex) {
      // Speaking agent gently gravitates slightly toward stage centre
      baseAnchorX = agent.anchorX + (bounds.centerX - agent.anchorX) * 0.2;
      baseAnchorY = agent.anchorY + (bounds.centerY - agent.anchorY) * 0.16;
    }

    const desiredX = baseAnchorX + wx * wanderAmpX;
    const desiredY = baseAnchorY + wy * wanderAmpY;
    const clampedDesired = clampPointToOrbBounds(desiredX, desiredY, bounds, margins[i]);

    ax[i] += (clampedDesired.x - body.x) * homeSpring;
    ay[i] += (clampedDesired.y - body.y) * homeSpring;
  }

  // 2. Multi-agent interaction: listening peers gently lean toward the active speaker
  if (count >= 2 && hasSpeaker) {
    const speakerBody = bodies[speakerIndex];
    const speakerAgent = agents[speakerIndex];
    for (let i = 0; i < count; i++) {
      if (i === speakerIndex) continue;
      const body = bodies[i];
      const dx = speakerBody.x - body.x;
      const dy = speakerBody.y - body.y;
      const dist = Math.hypot(dx, dy);
      const minSep = (agents[i].radius + speakerAgent.radius) * 1.32 + 18;
      const preferredDist = minSep * 1.32;
      if (dist > preferredDist) {
        const pull = Math.min(18, (dist - preferredDist) * 0.22);
        ax[i] += (dx / dist) * pull;
        ay[i] += (dy / dist) * pull;
      }
    }
  }

  // 3. Soft pairwise repulsion so orbs never collide or overlap while drifting
  for (let i = 0; i < count; i++) {
    for (let j = i + 1; j < count; j++) {
      const dx = bodies[i].x - bodies[j].x;
      const dy = bodies[i].y - bodies[j].y;
      const dist = Math.hypot(dx, dy);
      const minSep = (agents[i].radius + agents[j].radius) * 1.32 + 18;
      if (dist < minSep) {
        let nx: number;
        let ny: number;
        if (dist > 1e-4) {
          nx = dx / dist;
          ny = dy / dist;
        } else {
          const fallbackAngle = (i + j + 1) * 1.618034;
          nx = Math.cos(fallbackAngle);
          ny = Math.sin(fallbackAngle);
        }
        const overlapRatio = (minSep - dist) / minSep;
        const repelAccel = overlapRatio * overlapRatio * 220 + overlapRatio * 95;
        ax[i] += nx * repelAccel;
        ay[i] += ny * repelAccel;
        ax[j] -= nx * repelAccel;
        ay[j] -= ny * repelAccel;
      }
    }
  }

  // 4. Soft edge cushion so orbs curve smoothly away from safe boundaries
  const cushion = 26;
  for (let i = 0; i < count; i++) {
    const body = bodies[i];
    const margin = margins[i];
    const minX = bounds.left + margin.padX;
    const maxX = bounds.right - margin.padX;
    const minY = bounds.top + margin.padTop;
    const maxY = bounds.bottom - margin.padBottom;

    if (minX < maxX) {
      if (body.x - minX < cushion) {
        ax[i] += ((cushion - (body.x - minX)) / cushion) * 28;
      } else if (maxX - body.x < cushion) {
        ax[i] -= ((cushion - (maxX - body.x)) / cushion) * 28;
      }
    }
    if (minY < maxY) {
      if (body.y - minY < cushion) {
        ay[i] += ((cushion - (body.y - minY)) / cushion) * 28;
      } else if (maxY - body.y < cushion) {
        ay[i] -= ((cushion - (maxY - body.y)) / cushion) * 28;
      }
    }
  }

  // 5. Integrate damped velocity and enforce gentle speed cap
  const damping = Math.exp(-2.6 * dt);
  const maxSpeed = Math.min(34, Math.max(16, Math.min(bounds.width, bounds.height) * 0.05));
  for (let i = 0; i < count; i++) {
    const body = bodies[i];
    body.vx = (body.vx + ax[i] * dt) * damping;
    body.vy = (body.vy + ay[i] * dt) * damping;

    const speed = Math.hypot(body.vx, body.vy);
    if (speed > maxSpeed) {
      const scale = maxSpeed / speed;
      body.vx *= scale;
      body.vy *= scale;
    }

    body.x += body.vx * dt;
    body.y += body.vy * dt;
  }

  // 6. Hard non-overlap correction pass for extreme close starts, then strict bounds clamp
  for (let i = 0; i < count; i++) {
    for (let j = i + 1; j < count; j++) {
      const dx = bodies[i].x - bodies[j].x;
      const dy = bodies[i].y - bodies[j].y;
      const dist = Math.hypot(dx, dy);
      const hardSep = agents[i].radius + agents[j].radius + 8;
      if (dist < hardSep) {
        let nx: number;
        let ny: number;
        if (dist > 1e-4) {
          nx = dx / dist;
          ny = dy / dist;
        } else {
          const fallbackAngle = (i + j + 1) * 1.618034;
          nx = Math.cos(fallbackAngle);
          ny = Math.sin(fallbackAngle);
        }
        const push = (hardSep - dist) * 0.5 * Math.min(1, dt * 12);
        bodies[i].x += nx * push;
        bodies[i].y += ny * push;
        bodies[j].x -= nx * push;
        bodies[j].y -= ny * push;
      }
    }
  }

  for (let i = 0; i < count; i++) {
    const body = bodies[i];
    const clamped = clampPointToOrbBounds(body.x, body.y, bounds, margins[i]);
    body.x = clamped.x;
    body.y = clamped.y;
    if (clamped.clampedX) body.vx *= 0.25;
    if (clamped.clampedY) body.vy *= 0.25;
  }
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
