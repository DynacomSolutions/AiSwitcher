import { useEffect, useRef } from "react";
import { computeAuraLayout } from "./aura-layout";
import type { AuraPalette, VoiceState } from "./model";

export interface VoiceAuraAgent {
  id: string;
  name: string;
  palette: AuraPalette;
  state: VoiceState;
  isFocused?: boolean;
}

export interface VoiceAuraCanvasProps {
  state: VoiceState;
  palette: AuraPalette;
  agents?: readonly VoiceAuraAgent[];
  secondaryPalettes?: readonly AuraPalette[];
  inputAnalyser: AnalyserNode | null;
  outputAnalyser: AnalyserNode | null;
  muted: boolean;
}

interface OrbAnimState {
  x: number;
  y: number;
  scale: number;
  energy: number;
  rgb: [number, number, number];
  secRgb: [number, number, number];
  phaseOffset: number;
  initialised: boolean;
}

const BACKDROP_HEX = "#090a0f";

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function sampleLevel(analyser: AnalyserNode | null, buffer: Uint8Array<ArrayBuffer>): number {
  if (!analyser) return 0;
  analyser.getByteFrequencyData(buffer);
  let sum = 0;
  const bins = Math.min(buffer.length, 48);
  for (let i = 1; i < bins; i++) sum += buffer[i];
  return Math.min(1, sum / (bins * 165));
}

function sampleSpectrum(analyser: AnalyserNode | null, buffer: Uint8Array<ArrayBuffer>, count: number): number[] {
  const out = new Array<number>(count).fill(0);
  if (!analyser) return out;
  analyser.getByteFrequencyData(buffer);
  const step = Math.max(1, Math.floor(Math.min(buffer.length, 96) / count));
  for (let i = 0; i < count; i++) {
    out[i] = buffer[Math.min(buffer.length - 1, i * step + 1)] / 255;
  }
  return out;
}

function targetEnergyForState(st: VoiceState, rawIn: number, rawOut: number): number {
  if (st === "speaking") return Math.max(0.28, rawOut * 1.4);
  if (st === "thinking") return 0.28;
  if (st === "connecting") return 0.2;
  if (st === "listening") return Math.max(0.11, rawIn * 1.25);
  if (st === "error") return 0.1;
  return 0.06;
}

function targetScaleForAgent(st: VoiceState, isFocused: boolean, hasSpeaker: boolean): number {
  if (st === "speaking") return 1.24;
  if (st === "thinking") return 1.1;
  if (st === "connecting") return 1.04;
  if (st === "listening") return hasSpeaker ? 0.9 : 0.98;
  if (st === "error") return 0.88;
  return isFocused ? 1.02 : 0.92;
}

export function VoiceAuraCanvas({
  state,
  palette,
  agents,
  secondaryPalettes = [],
  inputAnalyser,
  outputAnalyser,
  muted,
}: VoiceAuraCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef({ state, palette, agents, secondaryPalettes, inputAnalyser, outputAnalyser, muted });
  propsRef.current = { state, palette, agents, secondaryPalettes, inputAnalyser, outputAnalyser, muted };

  const auraCount = agents && agents.length > 0 ? agents.length : 1 + secondaryPalettes.length;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
    let rafId = 0;
    let width = 0;
    let height = 0;
    let dpr = 1;

    const freqBuffer = new Uint8Array(new ArrayBuffer(128));
    let smoothLevel = 0;
    let currentRgb: [number, number, number] = [...propsRef.current.palette.rgb];
    let currentSecRgb: [number, number, number] = [...propsRef.current.palette.secondaryRgb];
    let phase = 0;

    const orbStates = new Map<string, OrbAnimState>();

    const particles = Array.from({ length: 32 }, (_, i) => ({
      angle: (i / 32) * Math.PI * 2,
      radiusOffset: 0.94 + (i % 7) * 0.07,
      speed: (i % 2 === 0 ? 1 : -1) * (0.11 + (i % 5) * 0.04),
      size: 1.1 + (i % 4) * 0.55,
      wobble: i * 1.17,
    }));

    const syncCanvasBuffer = (): boolean => {
      const rect = canvas.getBoundingClientRect();
      const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
      const nextW = Math.max(1, rect.width);
      const nextH = Math.max(1, rect.height);
      const targetPixelW = Math.round(nextW * nextDpr);
      const targetPixelH = Math.round(nextH * nextDpr);
      const changed =
        canvas.width !== targetPixelW ||
        canvas.height !== targetPixelH ||
        Math.abs(width - nextW) > 0.5 ||
        Math.abs(height - nextH) > 0.5 ||
        dpr !== nextDpr;

      width = nextW;
      height = nextH;
      dpr = nextDpr;

      if (canvas.width !== targetPixelW || canvas.height !== targetPixelH) {
        canvas.width = targetPixelW;
        canvas.height = targetPixelH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return changed;
    };

    const drawSingleOrb = (
      cx: number,
      cy: number,
      baseRadius: number,
      maxSafeRadius: number,
      r1: number,
      g1: number,
      b1: number,
      r2: number,
      g2: number,
      b2: number,
      level: number,
      st: VoiceState,
      spectrum: number[],
      now: number,
      localPhase: number,
      ringPoints: number,
      ambientIntensity: number,
    ) => {
      const isError = st === "error";

      // Atmospheric bloom feathering cleanly to rgba(..., 0)
      const outerHaloR = Math.min(maxSafeRadius, baseRadius * (2.25 + level * 0.35));
      const bloom = ctx.createRadialGradient(cx, cy, baseRadius * 0.15, cx, cy, outerHaloR);
      bloom.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${(0.24 + level * 0.16) * ambientIntensity})`);
      bloom.addColorStop(0.24, `rgba(${r1}, ${g1}, ${b1}, ${(0.14 + level * 0.1) * ambientIntensity})`);
      bloom.addColorStop(0.48, `rgba(${r2}, ${g2}, ${b2}, ${(0.065 + level * 0.05) * ambientIntensity})`);
      bloom.addColorStop(0.74, `rgba(${r2}, ${g2}, ${b2}, ${(0.018 + level * 0.015) * ambientIntensity})`);
      bloom.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
      ctx.fillStyle = bloom;
      ctx.beginPath();
      ctx.arc(cx, cy, outerHaloR, 0, Math.PI * 2);
      ctx.fill();

      // State-specific outer kinetic arcs (connecting / thinking)
      if (st === "connecting" || st === "thinking") {
        const arcs = st === "thinking" ? 3 : 2;
        for (let a = 0; a < arcs; a++) {
          const arcR = baseRadius * (1.26 + a * 0.15);
          const start = localPhase * (a % 2 === 0 ? 1.5 : -1.2) + (a * Math.PI * 2) / arcs;
          const span = st === "thinking" ? Math.PI * 0.65 : Math.PI * 0.45;
          ctx.strokeStyle = `rgba(${a % 2 === 0 ? `${r1},${g1},${b1}` : `${r2},${g2},${b2}`}, ${0.42 - a * 0.1})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(cx, cy, arcR, start, start + span);
          ctx.stroke();
        }
      }

      // Audio-reactive harmonic frequency ring
      const ringRadius = baseRadius * (1.12 + level * 0.2);
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= ringPoints; i++) {
        const idx = i % ringPoints;
        const theta = (idx / ringPoints) * Math.PI * 2;
        const spec = spectrum[idx % spectrum.length] ?? 0;
        const waveScale = Math.min(1, baseRadius / 72);
        const wave =
          Math.sin(theta * 3 + localPhase * 2.1) * (3.5 + level * 11) * waveScale +
          Math.cos(theta * 5 - localPhase * 1.6) * (2.5 + level * 7.5) * waveScale +
          spec * (st === "speaking" ? 28 : st === "listening" ? 18 : 9) * waveScale;
        const r = ringRadius + wave;
        const x = cx + Math.cos(theta) * r;
        const y = cy + Math.sin(theta) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      const ringGrad = ctx.createLinearGradient(cx - ringRadius, cy - ringRadius, cx + ringRadius, cy + ringRadius);
      ringGrad.addColorStop(
        0,
        `rgba(${r1}, ${g1}, ${b1}, ${(0.45 + level * 0.38) * (isError ? 0.65 : 1) * Math.max(0.7, ambientIntensity)})`,
      );
      ringGrad.addColorStop(
        1,
        `rgba(${r2}, ${g2}, ${b2}, ${(0.3 + level * 0.35) * (isError ? 0.55 : 1) * Math.max(0.7, ambientIntensity)})`,
      );
      ctx.strokeStyle = ringGrad;
      ctx.lineWidth = 1.4 + level * 1.4;
      ctx.stroke();
      ctx.restore();

      // Counter-rotating organic harmonic petal layers
      for (let layer = 0; layer < 2; layer++) {
        const dir = layer === 0 ? 1 : -1;
        const layerR = baseRadius * (0.92 + layer * 0.08 + level * (0.13 + layer * 0.05));
        const waveScale = Math.min(1, baseRadius / 76);
        ctx.save();
        ctx.beginPath();
        for (let i = 0; i <= ringPoints; i++) {
          const idx = i % ringPoints;
          const theta = (idx / ringPoints) * Math.PI * 2;
          const spec = spectrum[(idx * 2) % spectrum.length] ?? 0;
          const morph =
            Math.sin(theta * (3 + layer) + localPhase * 1.7 * dir) * (5 + level * 14) * waveScale +
            Math.sin(theta * (6 - layer) - localPhase * 1.2 * dir) * (2.5 + level * 9) * waveScale +
            spec * (st === "speaking" ? 22 : 11) * waveScale;
          const r = layerR + morph;
          const x = cx + Math.cos(theta) * r;
          const y = cy + Math.sin(theta) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        const fillGrad = ctx.createRadialGradient(
          cx - baseRadius * 0.22 * dir,
          cy - baseRadius * 0.18,
          baseRadius * 0.06,
          cx,
          cy,
          layerR * 1.25,
        );
        fillGrad.addColorStop(0, `rgba(255, 255, 255, ${(0.2 + level * 0.2) * (isError ? 0.6 : 1) * ambientIntensity})`);
        fillGrad.addColorStop(
          0.35,
          `rgba(${r1}, ${g1}, ${b1}, ${(0.38 - layer * 0.12 + level * 0.2) * (isError ? 0.7 : 1) * ambientIntensity})`,
        );
        fillGrad.addColorStop(
          0.72,
          `rgba(${r2}, ${g2}, ${b2}, ${(0.2 - layer * 0.06 + level * 0.12) * (isError ? 0.55 : 1) * ambientIntensity})`,
        );
        fillGrad.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
        ctx.fillStyle = fillGrad;
        ctx.fill();
        ctx.restore();
      }

      // Luminous inner core orb (feathers cleanly to 0 at edge)
      const breathe = Math.sin(now * 0.0022 + localPhase * 0.4) * 0.03;
      const coreR = baseRadius * (0.68 + breathe + level * 0.16);
      const core = ctx.createRadialGradient(
        cx - coreR * 0.2,
        cy - coreR * 0.22,
        coreR * 0.05,
        cx,
        cy,
        coreR,
      );
      core.addColorStop(0, `rgba(255, 255, 255, ${(isError ? 0.68 : 0.88 + level * 0.12) * Math.max(0.75, ambientIntensity)})`);
      core.addColorStop(
        0.28,
        `rgba(${Math.min(255, r1 + 55)}, ${Math.min(255, g1 + 55)}, ${Math.min(255, b1 + 55)}, ${(isError ? 0.7 : 0.85) * Math.max(0.75, ambientIntensity)})`,
      );
      core.addColorStop(0.68, `rgba(${r1}, ${g1}, ${b1}, ${(isError ? 0.45 : 0.58) * Math.max(0.7, ambientIntensity)})`);
      core.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
      ctx.fill();
    };

    const drawFilament = (
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      rgb1: [number, number, number],
      rgb2: [number, number, number],
      strength: number,
      bendDir: number,
      activePulse: boolean,
    ) => {
      const mx = (x1 + x2) * 0.5;
      const my = (y1 + y2) * 0.5;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const nx = -dy / dist;
      const ny = dx / dist;
      const bend = Math.min(34, dist * 0.12) * bendDir * (0.7 + Math.sin(phase * 0.9 + bendDir) * 0.3);
      const cpx = mx + nx * bend;
      const cpy = my + ny * bend;

      const grad = ctx.createLinearGradient(x1, y1, x2, y2);
      grad.addColorStop(0, `rgba(${rgb1[0]}, ${rgb1[1]}, ${rgb1[2]}, ${strength})`);
      grad.addColorStop(0.5, `rgba(255, 255, 255, ${strength * (activePulse ? 0.75 : 0.35)})`);
      grad.addColorStop(1, `rgba(${rgb2[0]}, ${rgb2[1]}, ${rgb2[2]}, ${strength * 0.85})`);

      ctx.save();
      ctx.strokeStyle = grad;
      ctx.lineWidth = activePulse ? 1.8 : 1.1;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo(cpx, cpy, x2, y2);
      ctx.stroke();

      // Soft glowing pulse travelling along the Bezier filament when active
      if (activePulse && !reducedMotion) {
        const t = (phase * 0.38 + (bendDir > 0 ? 0 : 0.5)) % 1;
        const inv = 1 - t;
        const px = inv * inv * x1 + 2 * inv * t * cpx + t * t * x2;
        const py = inv * inv * y1 + 2 * inv * t * cpy + t * t * y2;
        const pulseGrad = ctx.createRadialGradient(px, py, 0, px, py, 9);
        pulseGrad.addColorStop(0, "rgba(255, 255, 255, 0.9)");
        pulseGrad.addColorStop(0.4, `rgba(${rgb1[0]}, ${rgb1[1]}, ${rgb1[2]}, 0.55)`);
        pulseGrad.addColorStop(1, `rgba(${rgb1[0]}, ${rgb1[1]}, ${rgb1[2]}, 0)`);
        ctx.fillStyle = pulseGrad;
        ctx.beginPath();
        ctx.arc(px, py, 9, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    };

    const renderFrame = (now: number, advanceTime: boolean) => {
      const didResize = syncCanvasBuffer();

      const {
        state: st,
        palette: pal,
        agents: propAgents,
        secondaryPalettes: peers,
        inputAnalyser: inAn,
        outputAnalyser: outAn,
        muted: isMuted,
      } = propsRef.current;

      const rawIn = isMuted ? 0 : sampleLevel(inAn, freqBuffer);
      const rawOut = sampleLevel(outAn, freqBuffer);
      const activeAnalyser = st === "speaking" ? outAn : st === "listening" ? (isMuted ? null : inAn) : outAn ?? inAn;
      const spectrum = sampleSpectrum(activeAnalyser, freqBuffer, 64);

      const targetEnergy = targetEnergyForState(st, rawIn, rawOut);
      if (advanceTime) {
        smoothLevel = lerp(smoothLevel, targetEnergy, 0.14);
        const speedFactor =
          reducedMotion
            ? 0.002
            : st === "speaking"
              ? 0.028 + smoothLevel * 0.03
              : st === "thinking"
                ? 0.032
                : st === "connecting"
                  ? 0.024
                  : st === "listening"
                    ? 0.014 + smoothLevel * 0.02
                    : 0.007;
        phase += speedFactor;
      }

      // 1. Deep uniform dark console backdrop (#090a0f) — painted immediately after any buffer resize
      ctx.fillStyle = BACKDROP_HEX;
      ctx.fillRect(0, 0, width, height);

      // Build effective agent list
      const multiAgents: VoiceAuraAgent[] =
        propAgents && propAgents.length >= 2
          ? [...propAgents]
          : !propAgents && peers.length > 0
            ? [
                { id: "primary", name: "", palette: pal, state: st, isFocused: true },
                ...peers.map((p, i) => ({ id: `peer-${i}`, name: "", palette: p, state: "listening" as VoiceState })),
              ]
            : [];

      if (multiAgents.length >= 2) {
        const slots = computeAuraLayout(multiAgents.length, width, height);
        const cx = width * 0.5;
        const cy = height < 680 ? height * 0.42 : height * 0.44;
        const activeIds = new Set(multiAgents.map((a) => a.id));
        for (const key of orbStates.keys()) {
          if (!activeIds.has(key)) orbStates.delete(key);
        }

        const speakerIndex = multiAgents.findIndex((a) => a.state === "speaking" || a.state === "thinking");
        const focusIndex =
          speakerIndex >= 0
            ? speakerIndex
            : Math.max(0, multiAgents.findIndex((a) => a.isFocused));
        const hasActiveSpeaker = speakerIndex >= 0;

        // First pass: update animated positions, scales, energies, and colours
        const resolvedOrbs = multiAgents.map((agent, idx) => {
          const slot = slots[idx] ?? slots[0];
          const isError = agent.state === "error";
          const targetRgb: [number, number, number] = isError ? [220, 68, 82] : agent.palette.rgb;
          const targetSecRgb: [number, number, number] = isError ? [127, 29, 45] : agent.palette.secondaryRgb;

          let anim = orbStates.get(agent.id);
          if (!anim) {
            anim = {
              x: slot.x,
              y: slot.y,
              scale: targetScaleForAgent(agent.state, Boolean(agent.isFocused), hasActiveSpeaker),
              energy: targetEnergyForState(agent.state, rawIn, rawOut),
              rgb: [...targetRgb],
              secRgb: [...targetSecRgb],
              phaseOffset: idx * 2.09,
              initialised: true,
            };
            orbStates.set(agent.id, anim);
          }

          // Compute subtle interaction drift
          let targetX = slot.x;
          let targetY = slot.y;
          if (!reducedMotion) {
            const speakerSlot = slots[focusIndex] ?? slots[0];
            if (idx === speakerIndex) {
              // Speaking/thinking agent pulls gently toward stage centre
              targetX = lerp(slot.x, cx, 0.14);
              targetY = lerp(slot.y, cy, 0.1);
            } else if (hasActiveSpeaker) {
              // Listening peers gently breathe slightly toward/away from active speaker
              const toSpeakerX = speakerSlot.x - slot.x;
              const toSpeakerY = speakerSlot.y - slot.y;
              const driftAmt = 0.04 + Math.sin(phase * 0.85 + anim.phaseOffset) * 0.035;
              targetX = slot.x + toSpeakerX * driftAmt;
              targetY = slot.y + toSpeakerY * driftAmt;
            } else {
              // Calm ambient floating motion in standby / listening
              targetX = slot.x + Math.cos(phase * 0.65 + anim.phaseOffset) * 4;
              targetY = slot.y + Math.sin(phase * 0.8 + anim.phaseOffset) * 4;
            }
          }

          const targetScale = targetScaleForAgent(agent.state, Boolean(agent.isFocused), hasActiveSpeaker);
          const targetAgentEnergy = targetEnergyForState(agent.state, rawIn, rawOut);

          if (didResize) {
            // Snap immediately on container resize so orbs stay centered cleanly without lagging
            anim.x = targetX;
            anim.y = targetY;
          } else if (advanceTime) {
            anim.x = lerp(anim.x, targetX, 0.1);
            anim.y = lerp(anim.y, targetY, 0.1);
          }

          if (advanceTime) {
            anim.scale = lerp(anim.scale, targetScale, 0.09);
            anim.energy = lerp(anim.energy, targetAgentEnergy, 0.14);
            for (let c = 0; c < 3; c++) {
              anim.rgb[c] = lerp(anim.rgb[c], targetRgb[c], 0.08);
              anim.secRgb[c] = lerp(anim.secRgb[c], targetSecRgb[c], 0.08);
            }
          }

          return {
            agent,
            slot,
            anim,
            rgb: anim.rgb.map((v) => Math.round(v)) as [number, number, number],
            secRgb: anim.secRgb.map((v) => Math.round(v)) as [number, number, number],
          };
        });

        // Second pass: luminous connection filaments between focus/speaker and peers
        const hub = resolvedOrbs[focusIndex] ?? resolvedOrbs[0];
        for (let i = 0; i < resolvedOrbs.length; i++) {
          if (i === focusIndex) continue;
          const peer = resolvedOrbs[i];
          const isHubSpeaking = hub.agent.state === "speaking" || hub.agent.state === "thinking";
          const strength = isHubSpeaking ? 0.34 + hub.anim.energy * 0.25 : 0.14 + smoothLevel * 0.08;
          drawFilament(
            hub.anim.x,
            hub.anim.y,
            peer.anim.x,
            peer.anim.y,
            hub.rgb,
            peer.rgb,
            strength,
            i % 2 === 0 ? 1 : -1,
            isHubSpeaking,
          );
        }

        // Subtle peer-to-peer gossamer ring for 3+ agents
        if (resolvedOrbs.length >= 3) {
          for (let i = 0; i < resolvedOrbs.length; i++) {
            const next = (i + 1) % resolvedOrbs.length;
            if (i === focusIndex || next === focusIndex) continue;
            drawFilament(
              resolvedOrbs[i].anim.x,
              resolvedOrbs[i].anim.y,
              resolvedOrbs[next].anim.x,
              resolvedOrbs[next].anim.y,
              resolvedOrbs[i].rgb,
              resolvedOrbs[next].rgb,
              0.09,
              1,
              false,
            );
          }
        }

        // Third pass: draw each agent's orb + orbiting particles + subtle colour-coded label
        const particlesPerOrb = Math.max(6, Math.floor(particles.length / resolvedOrbs.length));
        for (let idx = 0; idx < resolvedOrbs.length; idx++) {
          const { agent, slot, anim, rgb, secRgb } = resolvedOrbs[idx];
          const isError = agent.state === "error";
          const isSpeaking = agent.state === "speaking";
          const orbBaseR = Math.min(slot.maxSafeRadius * 0.54, slot.baseRadius * anim.scale);
          const ambientIntensity = isError
            ? 0.38
            : isSpeaking
              ? 1.15
              : agent.state === "thinking" || agent.isFocused
                ? 0.96
                : hasActiveSpeaker
                  ? 0.72
                  : 0.84;

          drawSingleOrb(
            anim.x,
            anim.y,
            orbBaseR,
            slot.maxSafeRadius,
            rgb[0],
            rgb[1],
            rgb[2],
            secRgb[0],
            secRgb[1],
            secRgb[2],
            anim.energy,
            agent.state,
            isSpeaking || agent.state === "listening" ? spectrum : [],
            now,
            phase + anim.phaseOffset,
            40,
            ambientIntensity,
          );

          // Per-orb particles
          const startP = (idx * particlesPerOrb) % particles.length;
          for (let k = 0; k < particlesPerOrb; k++) {
            const p = particles[(startP + k) % particles.length];
            if (advanceTime && !reducedMotion) {
              p.angle += p.speed * (0.005 + anim.energy * 0.018);
            }
            const orbitR = Math.min(
              slot.maxSafeRadius * 0.84,
              orbBaseR * (p.radiusOffset + 0.38 + anim.energy * 0.24 + Math.sin(phase + p.wobble) * 0.05),
            );
            const px = anim.x + Math.cos(p.angle) * orbitR;
            const py = anim.y + Math.sin(p.angle) * orbitR;
            const alpha =
              (0.14 + anim.energy * 0.34 + Math.sin(phase * 1.4 + p.wobble) * 0.08) *
              (isError ? 0.45 : ambientIntensity);
            ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.max(0.04, Math.min(0.8, alpha))})`;
            ctx.beginPath();
            ctx.arc(px, py, p.size * (0.75 + anim.energy * 0.35), 0, Math.PI * 2);
            ctx.fill();
          }

          // Subtle colour-coded label below each orb
          if (agent.name) {
            const labelY = Math.min(height - 18, anim.y + orbBaseR * 1.46 + 10);
            ctx.save();
            ctx.font = `${isSpeaking || agent.isFocused ? "600" : "500"} 11px ui-sans-serif, system-ui, -apple-system, sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            const textW = ctx.measureText(agent.name).width;
            const dotR = 3;
            const gap = 6;
            const totalW = dotR * 2 + gap + textW;
            const startX = anim.x - totalW * 0.5;

            ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${isSpeaking || agent.isFocused ? 0.95 : 0.7})`;
            ctx.beginPath();
            ctx.arc(startX + dotR, labelY, dotR, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle =
              isSpeaking
                ? "rgba(255, 255, 255, 0.92)"
                : agent.isFocused
                  ? "rgba(244, 244, 245, 0.78)"
                  : "rgba(161, 161, 170, 0.72)";
            ctx.fillText(agent.name, startX + dotR * 2 + gap + textW * 0.5, labelY);
            ctx.restore();
          }
        }
      } else {
        // Single-agent centred aura
        const activeAgent = propAgents?.[0];
        const singleState = activeAgent?.state ?? st;
        const singlePalette = activeAgent?.palette ?? pal;
        const isError = singleState === "error";
        const targetRgb: [number, number, number] = isError ? [220, 68, 82] : singlePalette.rgb;
        const targetSecRgb: [number, number, number] = isError ? [127, 29, 45] : singlePalette.secondaryRgb;

        if (advanceTime) {
          for (let i = 0; i < 3; i++) {
            currentRgb[i] = lerp(currentRgb[i], targetRgb[i], 0.06);
            currentSecRgb[i] = lerp(currentSecRgb[i], targetSecRgb[i], 0.06);
          }
        }

        const [r1, g1, b1] = currentRgb.map((v) => Math.round(v));
        const [r2, g2, b2] = currentSecRgb.map((v) => Math.round(v));
        const [slot] = computeAuraLayout(1, width, height);

        drawSingleOrb(
          slot.x,
          slot.y,
          slot.baseRadius,
          slot.maxSafeRadius,
          r1,
          g1,
          b1,
          r2,
          g2,
          b2,
          smoothLevel,
          singleState,
          spectrum,
          now,
          phase,
          64,
          isError ? 0.35 : 1,
        );

        // Orbiting particles reacting to amplitude
        for (const p of particles) {
          if (advanceTime && !reducedMotion) {
            p.angle += p.speed * (0.006 + smoothLevel * 0.02);
          }
          const orbitR = Math.min(
            slot.maxSafeRadius * 0.82,
            slot.baseRadius * (p.radiusOffset + 0.42 + smoothLevel * 0.28 + Math.sin(phase + p.wobble) * 0.05),
          );
          const px = slot.x + Math.cos(p.angle) * orbitR;
          const py = slot.y + Math.sin(p.angle) * orbitR;
          const alpha =
            (0.16 + smoothLevel * 0.38 + Math.sin(phase * 1.5 + p.wobble) * 0.1) * (isError ? 0.45 : 1);
          ctx.fillStyle = `rgba(${r1}, ${g1}, ${b1}, ${Math.max(0.04, Math.min(0.8, alpha))})`;
          ctx.beginPath();
          ctx.arc(px, py, p.size * (0.85 + smoothLevel * 0.45), 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };

    const onResize = () => {
      // Paint synchronously right after any buffer resize so no blank/flashed frame ever reaches the screen.
      renderFrame(performance.now(), false);
    };

    renderFrame(performance.now(), false);
    const observer = new ResizeObserver(onResize);
    observer.observe(canvas);

    const tick = (now: number) => {
      renderFrame(now, true);
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      data-slot="voice-aura-canvas"
      data-aura-count={auraCount}
      aria-label="Live audio-reactive voice aura"
      className="block h-full w-full select-none"
    />
  );
}
