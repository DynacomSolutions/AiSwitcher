import { describe, expect, test } from "bun:test";

import {
  clampPointToOrbBounds,
  computeAuraLayout,
  computeAuraSafeBounds,
  computeOrbSafeMargin,
  createAuraPhysicsBody,
  stepAuraPhysics,
  type AuraPhysicsAgentInput,
  type AuraPhysicsBody,
} from "../../apps/web/src/features/voice/aura-layout";

function buildScenario(
  count: number,
  width: number,
  height: number,
  speakerIndex = -1,
  hasLabels = count >= 2,
): {
  bounds: ReturnType<typeof computeAuraSafeBounds>;
  bodies: AuraPhysicsBody[];
  agents: AuraPhysicsAgentInput[];
} {
  const bounds = computeAuraSafeBounds(width, height);
  const slots = computeAuraLayout(count, width, height);
  const agents: AuraPhysicsAgentInput[] = slots.map((slot, idx) => ({
    id: `agent-${idx}`,
    anchorX: slot.x,
    anchorY: slot.y,
    radius: slot.baseRadius,
    maxSafeRadius: slot.maxSafeRadius,
    isSpeaker: idx === speakerIndex,
    isFocused: idx === 0,
    hasLabel: hasLabels,
  }));
  const bodies: AuraPhysicsBody[] = agents.map((agent, idx) => {
    const clamped = clampPointToOrbBounds(
      agent.anchorX,
      agent.anchorY,
      bounds,
      computeOrbSafeMargin(agent.radius, agent.hasLabel),
    );
    return createAuraPhysicsBody(agent.id, clamped.x, clamped.y, idx);
  });
  return { bounds, bodies, agents };
}

describe("voice aura floating physics", () => {
  test("single-agent orb floats slowly over time and stays strictly inside safe bounds", () => {
    for (const [w, h] of [
      [360, 680],
      [640, 760],
      [1280, 800],
    ] as const) {
      const { bounds, bodies, agents } = buildScenario(1, w, h, -1, false);
      const startX = bodies[0].x;
      const startY = bodies[0].y;
      const margin = computeOrbSafeMargin(agents[0].radius, false);

      let maxDisplacement = 0;
      let maxSpeed = 0;
      const dt = 1 / 60;

      for (let step = 0; step < 600; step++) {
        stepAuraPhysics({
          bodies,
          agents,
          bounds,
          timeSeconds: step * dt,
          dtSeconds: dt,
          reducedMotion: false,
        });

        const b = bodies[0];
        expect(Number.isFinite(b.x)).toBe(true);
        expect(Number.isFinite(b.y)).toBe(true);
        expect(b.x - margin.padX).toBeGreaterThanOrEqual(bounds.left - 1e-6);
        expect(b.x + margin.padX).toBeLessThanOrEqual(bounds.right + 1e-6);
        expect(b.y - margin.padTop).toBeGreaterThanOrEqual(bounds.top - 1e-6);
        expect(b.y + margin.padBottom).toBeLessThanOrEqual(bounds.bottom + 1e-6);

        const disp = Math.hypot(b.x - startX, b.y - startY);
        if (disp > maxDisplacement) maxDisplacement = disp;
        const speed = Math.hypot(b.vx, b.vy);
        if (speed > maxSpeed) maxSpeed = speed;
      }

      // Noticeable organic drift, yet slow and meditative
      expect(maxDisplacement).toBeGreaterThan(3);
      expect(maxSpeed).toBeLessThanOrEqual(35);
    }
  });

  test("multi-agent orbs float smoothly inside safe bounds at mobile and desktop sizes without colliding", () => {
    for (const [w, h] of [
      [360, 680],
      [640, 760],
      [1280, 800],
    ] as const) {
      for (const count of [2, 3, 4]) {
        const { bounds, bodies, agents } = buildScenario(count, w, h, -1, true);
        const startPositions = bodies.map((b) => ({ x: b.x, y: b.y }));
        const maxDisp = new Array<number>(count).fill(0);
        const dt = 1 / 60;

        for (let step = 0; step < 600; step++) {
          stepAuraPhysics({
            bodies,
            agents,
            bounds,
            timeSeconds: step * dt,
            dtSeconds: dt,
            reducedMotion: false,
          });

          for (let i = 0; i < count; i++) {
            const b = bodies[i];
            const margin = computeOrbSafeMargin(agents[i].radius, agents[i].hasLabel);
            const minX = bounds.left + margin.padX;
            const maxX = bounds.right - margin.padX;
            const minY = bounds.top + margin.padTop;
            const maxY = bounds.bottom - margin.padBottom;

            if (minX < maxX) {
              expect(b.x).toBeGreaterThanOrEqual(minX - 1e-6);
              expect(b.x).toBeLessThanOrEqual(maxX + 1e-6);
            }
            if (minY < maxY) {
              expect(b.y).toBeGreaterThanOrEqual(minY - 1e-6);
              expect(b.y).toBeLessThanOrEqual(maxY + 1e-6);
            }

            const disp = Math.hypot(b.x - startPositions[i].x, b.y - startPositions[i].y);
            if (disp > maxDisp[i]) maxDisp[i] = disp;

            for (let j = i + 1; j < count; j++) {
              const dist = Math.hypot(b.x - bodies[j].x, b.y - bodies[j].y);
              expect(dist).toBeGreaterThan(agents[i].radius + agents[j].radius);
            }
          }
        }

        for (let i = 0; i < count; i++) {
          expect(maxDisp[i]).toBeGreaterThan(2);
        }
      }
    }
  });

  test("pairwise repulsion separates overlapping orbs even when starting very close together", () => {
    const { bounds, bodies, agents } = buildScenario(3, 900, 760, -1, true);
    // Force all three orbs to start nearly on top of each other at stage centre
    bodies[0].x = bounds.centerX;
    bodies[0].y = bounds.centerY;
    bodies[1].x = bounds.centerX + 2;
    bodies[1].y = bounds.centerY + 1;
    bodies[2].x = bounds.centerX - 1;
    bodies[2].y = bounds.centerY - 2;

    const dt = 1 / 60;
    for (let step = 0; step < 300; step++) {
      stepAuraPhysics({
        bodies,
        agents,
        bounds,
        timeSeconds: step * dt,
        dtSeconds: dt,
        reducedMotion: false,
      });
    }

    for (let i = 0; i < bodies.length; i++) {
      for (let j = i + 1; j < bodies.length; j++) {
        const dist = Math.hypot(bodies[i].x - bodies[j].x, bodies[i].y - bodies[j].y);
        expect(dist).toBeGreaterThan(agents[i].radius + agents[j].radius);
      }
    }
  });

  test("listening peers gently lean closer toward an active speaker while maintaining safe separation", () => {
    const idleScenario = buildScenario(2, 1280, 800, -1, true);
    const speakingScenario = buildScenario(2, 1280, 800, 0, true);

    const dt = 1 / 60;
    for (let step = 0; step < 360; step++) {
      stepAuraPhysics({
        bodies: idleScenario.bodies,
        agents: idleScenario.agents,
        bounds: idleScenario.bounds,
        timeSeconds: step * dt,
        dtSeconds: dt,
        reducedMotion: false,
      });
      stepAuraPhysics({
        bodies: speakingScenario.bodies,
        agents: speakingScenario.agents,
        bounds: speakingScenario.bounds,
        timeSeconds: step * dt,
        dtSeconds: dt,
        reducedMotion: false,
      });
    }

    const idleDist = Math.hypot(
      idleScenario.bodies[0].x - idleScenario.bodies[1].x,
      idleScenario.bodies[0].y - idleScenario.bodies[1].y,
    );
    const speakingDist = Math.hypot(
      speakingScenario.bodies[0].x - speakingScenario.bodies[1].x,
      speakingScenario.bodies[0].y - speakingScenario.bodies[1].y,
    );

    expect(speakingDist).toBeLessThan(idleDist);
    expect(speakingDist).toBeGreaterThan(
      speakingScenario.agents[0].radius + speakingScenario.agents[1].radius,
    );
  });

  test("reduced-motion mode disables floating drift cleanly and holds static anchors", () => {
    for (const count of [1, 3]) {
      const { bounds, bodies, agents } = buildScenario(count, 900, 760, count === 3 ? 0 : -1, count > 1);
      // Seed non-zero velocity to confirm reduced motion zeroes it
      for (const b of bodies) {
        b.vx = 14;
        b.vy = -9;
      }

      const expected = agents.map((agent) =>
        clampPointToOrbBounds(
          agent.anchorX,
          agent.anchorY,
          bounds,
          computeOrbSafeMargin(agent.radius, agent.hasLabel),
        ),
      );

      const dt = 1 / 60;
      for (let step = 0; step < 180; step++) {
        stepAuraPhysics({
          bodies,
          agents,
          bounds,
          timeSeconds: step * dt,
          dtSeconds: dt,
          reducedMotion: true,
        });

        for (let i = 0; i < count; i++) {
          expect(bodies[i].x).toBeCloseTo(expected[i].x, 6);
          expect(bodies[i].y).toBeCloseTo(expected[i].y, 6);
          expect(bodies[i].vx).toBe(0);
          expect(bodies[i].vy).toBe(0);
        }
      }
    }
  });
});
