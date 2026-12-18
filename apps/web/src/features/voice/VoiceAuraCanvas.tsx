import { useEffect, useRef, useState } from "react";
import { PhoneOff, X } from "lucide-react";

import { ProviderIcon } from "@/components/provider-icon";
import { cn } from "@/lib/utils";
import type { VoiceProviderId } from "@/types/api";
import {
  clampPointToOrbBounds,
  computeAuraLayout,
  computeAuraSafeBounds,
  computeOrbSafeMargin,
  createAuraPhysicsBody,
  stepAuraPhysics,
  type AuraPhysicsAgentInput,
  type AuraPhysicsBody,
} from "./aura-layout";
import { selectActiveAuraAgents, type AuraPalette, type VoiceState } from "./model";
import {
  computeSpeakingVisualiserBars,
  computeThinkingRipples,
  orbStateCue,
  sampleAudioRms,
} from "./orb-visuals";

export interface VoiceAuraAgent {
  id: string;
  name: string;
  provider?: VoiceProviderId;
  palette: AuraPalette;
  state: VoiceState;
  isFocused?: boolean;
  /** Optional explicit live audio level in [0, 1] (combined with live output analyser RMS). */
  audioLevel?: number;
  /** Optional live progress text while connecting/reconnecting (e.g. PersonaPlex 0x03 status). */
  connectStatus?: string;
  /** Optional formatted elapsed time while connecting/reconnecting (e.g. "42s", "1m 15s"). */
  connectElapsedText?: string;
  /** Optional formatted ETA while connecting/reconnecting (e.g. "~2m remaining"). */
  connectEtaText?: string | null;
}

export interface VoiceAuraCanvasProps {
  state: VoiceState;
  palette: AuraPalette;
  agents?: readonly VoiceAuraAgent[];
  secondaryPalettes?: readonly AuraPalette[];
  inputAnalyser: AnalyserNode | null;
  outputAnalyser: AnalyserNode | null;
  muted: boolean;
  onRemoveAgent?: (agentId: string) => void;
}

interface OrbAnimState {
  body: AuraPhysicsBody;
  scale: number;
  energy: number;
  rgb: [number, number, number];
  secRgb: [number, number, number];
  phaseOffset: number;
}

const BACKDROP_HEX = "#090a0f";
const LONG_PRESS_MS = 380;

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
  if (st === "speaking") return Math.max(0.32, rawOut * 1.45);
  if (st === "thinking") return 0.28;
  if (st === "connecting" || st === "reconnecting") return 0.2;
  if (st === "listening") return Math.max(0.11, rawIn * 1.25);
  if (st === "error") return 0.1;
  return 0.06;
}

function targetScaleForAgent(st: VoiceState, isFocused: boolean, hasSpeaker: boolean): number {
  if (st === "speaking") return 1.2;
  if (st === "thinking") return 1.08;
  if (st === "connecting" || st === "reconnecting") return 1.04;
  if (st === "listening") return hasSpeaker ? 0.92 : 0.98;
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
  onRemoveAgent,
}: VoiceAuraCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayLayerRef = useRef<HTMLDivElement | null>(null);
  const orbOverlayRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const longPressTimerRef = useRef<number | null>(null);
  const openedByLongPressRef = useRef(false);

  const [selectedOrbId, setSelectedOrbId] = useState<string | null>(null);

  const propsRef = useRef({ state, palette, agents, secondaryPalettes, inputAnalyser, outputAnalyser, muted });
  propsRef.current = { state, palette, agents, secondaryPalettes, inputAnalyser, outputAnalyser, muted };

  const activeAgents = selectActiveAuraAgents(agents);
  const auraCount = agents !== undefined ? activeAgents.length : 1 + secondaryPalettes.length;

  // Derived popover state: auto-closes if the selected agent leaves the call
  const openPopoverAgentId =
    selectedOrbId && activeAgents.some((a) => a.id === selectedOrbId) ? selectedOrbId : null;

  useEffect(() => {
    if (!openPopoverAgentId) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-slot="voice-orb-popover"]') || target?.closest('[data-slot="voice-orb-hit"]')) {
        return;
      }
      setSelectedOrbId(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedOrbId(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openPopoverAgentId]);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current !== null) {
        window.clearTimeout(longPressTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotionQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const isReducedMotion = () => reducedMotionQuery?.matches ?? false;
    let rafId = 0;
    let width = 0;
    let height = 0;
    let prevWidth = 0;
    let prevHeight = 0;
    let dpr = 1;
    let lastFrameMs = performance.now();
    let simTimeSeconds = 0;

    const freqBuffer = new Uint8Array(new ArrayBuffer(128));
    const timeBuffer = new Uint8Array(new ArrayBuffer(128));
    let smoothLevel = 0;
    let currentRgb: [number, number, number] = [...propsRef.current.palette.rgb];
    let currentSecRgb: [number, number, number] = [...propsRef.current.palette.secondaryRgb];
    let phase = 0;

    const orbStates = new Map<string, OrbAnimState>();
    let singleBody: AuraPhysicsBody | null = null;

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

      prevWidth = width;
      prevHeight = height;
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

    const syncOrbOverlay = (
      agentId: string,
      cx: number,
      cy: number,
      orbRadius: number,
      safeBottom: number,
    ) => {
      const el = orbOverlayRefs.current.get(agentId);
      if (!el) return;
      const clampedLabelOffset = Math.min(
        Math.max(orbRadius * 1.18 + 14, orbRadius + 18),
        Math.max(orbRadius + 12, safeBottom - cy - 12),
      );
      const iconBadgeSize = Math.round(Math.max(34, Math.min(54, orbRadius * 0.68)));
      const hitDiameter = Math.round(Math.max(68, orbRadius * 2.1));
      el.style.transform = `translate3d(${cx.toFixed(1)}px, ${cy.toFixed(1)}px, 0)`;
      el.style.setProperty("--orb-hit-size", `${hitDiameter}px`);
      el.style.setProperty("--orb-badge-size", `${iconBadgeSize}px`);
      el.style.setProperty("--orb-label-offset", `${clampedLabelOffset.toFixed(1)}px`);
      el.style.opacity = "1";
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
      const isSpeaking = st === "speaking";
      const isThinking = st === "thinking";
      const isConnecting = st === "connecting" || st === "reconnecting";

      // 1. Atmospheric bloom feathering cleanly to rgba(..., 0)
      const edgeLimit = Math.max(baseRadius * 1.15, Math.min(cx, width - cx, cy, height - cy));
      const calmBreath = !isSpeaking && !isThinking ? Math.sin(now * 0.0018 + localPhase * 0.35) * 0.08 : 0;
      const outerHaloR = Math.min(
        maxSafeRadius,
        edgeLimit,
        baseRadius * (2.15 + level * 0.32 + calmBreath),
      );
      const bloom = ctx.createRadialGradient(cx, cy, baseRadius * 0.15, cx, cy, outerHaloR);
      bloom.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${(0.24 + level * 0.16) * ambientIntensity})`);
      bloom.addColorStop(0.28, `rgba(${r1}, ${g1}, ${b1}, ${(0.14 + level * 0.09) * ambientIntensity})`);
      bloom.addColorStop(0.54, `rgba(${r2}, ${g2}, ${b2}, ${(0.06 + level * 0.045) * ambientIntensity})`);
      bloom.addColorStop(0.78, `rgba(${r2}, ${g2}, ${b2}, ${(0.016 + level * 0.012) * ambientIntensity})`);
      bloom.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
      ctx.fillStyle = bloom;
      ctx.beginPath();
      ctx.arc(cx, cy, outerHaloR, 0, Math.PI * 2);
      ctx.fill();

      // 2. Counter-rotating organic harmonic petal layers (subtle in listening/idle, energized in speaking/thinking)
      const morphAmp = isSpeaking ? 1 : isThinking ? 0.55 : 0.38;
      for (let layer = 0; layer < 2; layer++) {
        const dir = layer === 0 ? 1 : -1;
        const layerR = baseRadius * (0.9 + layer * 0.07 + level * (0.1 + layer * 0.04) + calmBreath * 0.5);
        const waveScale = Math.min(1, baseRadius / 76) * morphAmp;
        ctx.save();
        ctx.beginPath();
        for (let i = 0; i <= ringPoints; i++) {
          const idx = i % ringPoints;
          const theta = (idx / ringPoints) * Math.PI * 2;
          const spec = isSpeaking ? (spectrum[(idx * 2) % spectrum.length] ?? 0) : 0;
          const morph =
            Math.sin(theta * (3 + layer) + localPhase * 1.5 * dir) * (4.5 + level * 12) * waveScale +
            Math.sin(theta * (6 - layer) - localPhase * 1.1 * dir) * (2.2 + level * 7) * waveScale +
            spec * 18 * waveScale;
          const r = layerR + morph;
          const x = cx + Math.cos(theta) * r;
          const y = cy + Math.sin(theta) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        const fillGrad = ctx.createRadialGradient(
          cx - baseRadius * 0.2 * dir,
          cy - baseRadius * 0.16,
          baseRadius * 0.06,
          cx,
          cy,
          layerR * 1.22,
        );
        fillGrad.addColorStop(0, `rgba(255, 255, 255, ${(0.18 + level * 0.18) * (isError ? 0.6 : 1) * ambientIntensity})`);
        fillGrad.addColorStop(
          0.38,
          `rgba(${r1}, ${g1}, ${b1}, ${(0.38 - layer * 0.11 + level * 0.18) * (isError ? 0.7 : 1) * ambientIntensity})`,
        );
        fillGrad.addColorStop(
          0.74,
          `rgba(${r2}, ${g2}, ${b2}, ${(0.2 - layer * 0.06 + level * 0.1) * (isError ? 0.55 : 1) * ambientIntensity})`,
        );
        fillGrad.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
        ctx.fillStyle = fillGrad;
        ctx.fill();
        ctx.restore();
      }

      // 3. Luminous inner core orb (calm gentle breathing glow)
      const breathe = Math.sin(now * 0.0022 + localPhase * 0.4) * (isSpeaking ? 0.035 : 0.045);
      const coreR = baseRadius * (0.72 + breathe + (isSpeaking ? level * 0.12 : level * 0.05));
      const core = ctx.createRadialGradient(
        cx - coreR * 0.2,
        cy - coreR * 0.22,
        coreR * 0.05,
        cx,
        cy,
        coreR,
      );
      core.addColorStop(0, `rgba(255, 255, 255, ${(isError ? 0.65 : 0.82 + level * 0.14) * Math.max(0.75, ambientIntensity)})`);
      core.addColorStop(
        0.32,
        `rgba(${Math.min(255, r1 + 50)}, ${Math.min(255, g1 + 50)}, ${Math.min(255, b1 + 50)}, ${(isError ? 0.68 : 0.82) * Math.max(0.75, ambientIntensity)})`,
      );
      core.addColorStop(0.72, `rgba(${r1}, ${g1}, ${b1}, ${(isError ? 0.45 : 0.56) * Math.max(0.7, ambientIntensity)})`);
      core.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
      ctx.fill();

      // 4. STATE-SPECIFIC VISUAL SIGNATURES
      if (isThinking) {
        // THINKING STATE: unmistakable animated concentric ripples radiating through & around the orb
        const ripples = computeThinkingRipples(localPhase, baseRadius, Math.min(maxSafeRadius, edgeLimit), 4);
        ctx.save();
        for (let rIdx = 0; rIdx < ripples.length; rIdx++) {
          const rip = ripples[rIdx];
          // Soft luminous halo behind each ripple
          ctx.strokeStyle = `rgba(${r1}, ${g1}, ${b1}, ${(rip.alpha * 0.36).toFixed(3)})`;
          ctx.lineWidth = rip.lineWidth + 3.5;
          ctx.beginPath();
          ctx.arc(cx, cy, rip.radius, 0, Math.PI * 2);
          ctx.stroke();

          // Crisp bright concentric ripple wave
          const isInnerBright = rIdx % 2 === 0;
          ctx.strokeStyle = isInnerBright
            ? `rgba(255, 255, 255, ${(rip.alpha * 0.85).toFixed(3)})`
            : `rgba(${Math.min(255, r1 + 65)}, ${Math.min(255, g1 + 65)}, ${Math.min(255, b1 + 65)}, ${(rip.alpha * 0.92).toFixed(3)})`;
          ctx.lineWidth = rip.lineWidth;
          ctx.beginPath();
          ctx.arc(cx, cy, rip.radius, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      } else if (isSpeaking) {
        // SPEAKING STATE: audio-reactive radial visualiser bars extending outward from orb perimeter
        const barCount = ringPoints >= 60 ? 48 : 36;
        const bars = computeSpeakingVisualiserBars({
          barCount,
          baseRadius,
          maxSafeRadius: Math.min(maxSafeRadius, edgeLimit),
          audioLevel: level,
          spectrum,
          phase: localPhase,
        });

        ctx.save();
        ctx.lineCap = "round";
        const barWidth = Math.max(2.2, Math.min(3.8, (baseRadius * Math.PI * 2) / (barCount * 2.7)));

        // Subtle crisp perimeter ring anchoring the radial visualiser bars
        ctx.strokeStyle = `rgba(${r1}, ${g1}, ${b1}, 0.55)`;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(cx, cy, baseRadius * 0.96, 0, Math.PI * 2);
        ctx.stroke();

        // Outer glow pass for radial bars
        for (const bar of bars) {
          const cosA = Math.cos(bar.angle);
          const sinA = Math.sin(bar.angle);
          const x0 = cx + cosA * bar.innerRadius;
          const y0 = cy + sinA * bar.innerRadius;
          const x1 = cx + cosA * bar.outerRadius;
          const y1 = cy + sinA * bar.outerRadius;

          ctx.strokeStyle = `rgba(${r1}, ${g1}, ${b1}, ${(bar.alpha * 0.34).toFixed(3)})`;
          ctx.lineWidth = barWidth + 3.2;
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.stroke();
        }

        // Crisp high-contrast radial visualiser bars
        for (const bar of bars) {
          const cosA = Math.cos(bar.angle);
          const sinA = Math.sin(bar.angle);
          const x0 = cx + cosA * bar.innerRadius;
          const y0 = cy + sinA * bar.innerRadius;
          const x1 = cx + cosA * bar.outerRadius;
          const y1 = cy + sinA * bar.outerRadius;

          const barGrad = ctx.createLinearGradient(x0, y0, x1, y1);
          barGrad.addColorStop(0, `rgba(${Math.min(255, r1 + 45)}, ${Math.min(255, g1 + 45)}, ${Math.min(255, b1 + 45)}, ${bar.alpha.toFixed(3)})`);
          barGrad.addColorStop(1, `rgba(255, 255, 255, ${Math.min(1, bar.alpha + 0.12).toFixed(3)})`);
          ctx.strokeStyle = barGrad;
          ctx.lineWidth = barWidth;
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.stroke();
        }
        ctx.restore();
      } else if (isConnecting) {
        // CONNECTING STATE: gentle rotating dotted arcs
        ctx.save();
        for (let a = 0; a < 2; a++) {
          const arcR = baseRadius * (1.18 + a * 0.14);
          const start = localPhase * (a === 0 ? 1.4 : -1.1) + a * Math.PI;
          ctx.strokeStyle = `rgba(${a === 0 ? `${r1},${g1},${b1}` : `${r2},${g2},${b2}`}, ${0.46 - a * 0.12})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(cx, cy, arcR, start, start + Math.PI * 0.45);
          ctx.stroke();
        }
        ctx.restore();
      } else {
        // LISTENING / IDLE STATE: calm, gentle breathing halo ring (visually distinct from ripples and bars)
        const calmRingR = baseRadius * (1.06 + calmBreath * 0.65 + level * 0.08);
        ctx.save();
        ctx.strokeStyle = `rgba(${r1}, ${g1}, ${b1}, ${((0.28 + level * 0.22) * Math.max(0.65, ambientIntensity)).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(cx, cy, calmRingR, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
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
      reducedMotion: boolean,
      shimmerSeed: number,
    ) => {
      const mx = (x1 + x2) * 0.5;
      const my = (y1 + y2) * 0.5;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const nx = -dy / dist;
      const ny = dx / dist;
      const sway = reducedMotion
        ? 0.72
        : 0.65 +
          Math.sin(simTimeSeconds * 0.55 + shimmerSeed) * 0.25 +
          Math.cos(simTimeSeconds * 0.31 + bendDir * 1.4) * 0.14;
      const bend = Math.min(44, dist * 0.15) * bendDir * sway;
      const cpx = mx + nx * bend;
      const cpy = my + ny * bend;

      const shimmer = reducedMotion
        ? 1
        : 0.84 +
          Math.sin(simTimeSeconds * 1.35 + shimmerSeed) * 0.12 +
          Math.cos(simTimeSeconds * 0.8 + shimmerSeed * 1.7) * 0.08;
      const effectiveStrength = Math.max(0.03, Math.min(0.85, strength * shimmer));

      const grad = ctx.createLinearGradient(x1, y1, x2, y2);
      grad.addColorStop(0, `rgba(${rgb1[0]}, ${rgb1[1]}, ${rgb1[2]}, ${effectiveStrength})`);
      grad.addColorStop(
        0.5,
        `rgba(255, 255, 255, ${effectiveStrength * (activePulse ? 0.82 : 0.42)})`,
      );
      grad.addColorStop(1, `rgba(${rgb2[0]}, ${rgb2[1]}, ${rgb2[2]}, ${effectiveStrength * 0.88})`);

      ctx.save();
      if (activePulse) {
        ctx.strokeStyle = `rgba(${rgb1[0]}, ${rgb1[1]}, ${rgb1[2]}, ${effectiveStrength * 0.26})`;
        ctx.lineWidth = 5.5;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(cpx, cpy, x2, y2);
        ctx.stroke();
      }

      ctx.strokeStyle = grad;
      ctx.lineWidth = activePulse ? 1.8 : 1.15;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo(cpx, cpy, x2, y2);
      ctx.stroke();

      if (activePulse && !reducedMotion) {
        const t = (simTimeSeconds * 0.28 + (bendDir > 0 ? 0 : 0.5) + shimmerSeed * 0.1) % 1;
        const inv = 1 - t;
        const px = inv * inv * x1 + 2 * inv * t * cpx + t * t * x2;
        const py = inv * inv * y1 + 2 * inv * t * cpy + t * t * y2;
        const pulseGrad = ctx.createRadialGradient(px, py, 0, px, py, 10);
        pulseGrad.addColorStop(0, "rgba(255, 255, 255, 0.92)");
        pulseGrad.addColorStop(0.4, `rgba(${rgb1[0]}, ${rgb1[1]}, ${rgb1[2]}, 0.58)`);
        pulseGrad.addColorStop(1, `rgba(${rgb1[0]}, ${rgb1[1]}, ${rgb1[2]}, 0)`);
        ctx.fillStyle = pulseGrad;
        ctx.beginPath();
        ctx.arc(px, py, 10, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    };

    const renderFrame = (now: number, advanceTime: boolean) => {
      const didResize = syncCanvasBuffer();
      const reducedMotion = isReducedMotion();
      const dtSeconds = advanceTime
        ? Math.max(0, Math.min(0.05, (now - lastFrameMs) / 1000))
        : 0;
      if (advanceTime) {
        lastFrameMs = now;
        if (!reducedMotion) {
          simTimeSeconds += dtSeconds;
        }
      }

      const safeBounds = computeAuraSafeBounds(width, height);

      const {
        state: st,
        palette: pal,
        agents: propAgents,
        secondaryPalettes: peers,
        inputAnalyser: inAn,
        outputAnalyser: outAn,
        muted: isMuted,
      } = propsRef.current;

      const rawIn = isMuted ? 0 : Math.max(sampleLevel(inAn, freqBuffer), sampleAudioRms(inAn, timeBuffer));
      const rawOutFreq = sampleLevel(outAn, freqBuffer);
      const rawOutRms = sampleAudioRms(outAn, timeBuffer);
      const rawOut = Math.max(rawOutFreq, rawOutRms);
      const activeAnalyser = st === "speaking" ? outAn : st === "listening" ? (isMuted ? null : inAn) : outAn ?? inAn;
      const spectrum = sampleSpectrum(activeAnalyser, freqBuffer, 64);

      const targetEnergy = targetEnergyForState(st, rawIn, rawOut);
      if (advanceTime) {
        smoothLevel = lerp(smoothLevel, targetEnergy, 0.16);
        const speedFactor =
          reducedMotion
            ? 0.002
            : st === "speaking"
              ? 0.03 + smoothLevel * 0.032
              : st === "thinking"
                ? 0.034
                : st === "connecting" || st === "reconnecting"
                  ? 0.024
                  : st === "listening"
                    ? 0.014 + smoothLevel * 0.018
                    : 0.007;
        phase += speedFactor;
      }

      // 1. Deep uniform dark console backdrop (#090a0f) — painted immediately after any buffer resize
      ctx.fillStyle = BACKDROP_HEX;
      ctx.fillRect(0, 0, width, height);

      // Build effective agent list (only agents actively in the room render orbs)
      const activePropAgents = selectActiveAuraAgents(propAgents);
      const multiAgents: VoiceAuraAgent[] =
        activePropAgents.length >= 2
          ? [...activePropAgents]
          : propAgents === undefined && peers.length > 0
            ? [
                { id: "primary", name: "", palette: pal, state: st, isFocused: true },
                ...peers.map((p, i) => ({ id: `peer-${i}`, name: "", palette: p, state: "listening" as VoiceState })),
              ]
            : [];

      if (multiAgents.length >= 2) {
        const slots = computeAuraLayout(multiAgents.length, width, height);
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

        // First pass: ensure anim states exist, update scales/energies/colours, and build physics inputs
        const physicsBodies: AuraPhysicsBody[] = [];
        const physicsAgents: AuraPhysicsAgentInput[] = [];
        const resolvedOrbs = multiAgents.map((agent, idx) => {
          const slot = slots[idx] ?? slots[0];
          const isError = agent.state === "error";
          const targetRgb: [number, number, number] = isError ? [220, 68, 82] : agent.palette.rgb;
          const targetSecRgb: [number, number, number] = isError ? [127, 29, 45] : agent.palette.secondaryRgb;
          const effectiveOut = Math.max(rawOut, agent.audioLevel ?? 0);

          let anim = orbStates.get(agent.id);
          if (!anim) {
            const initialScale = targetScaleForAgent(agent.state, Boolean(agent.isFocused), hasActiveSpeaker);
            const initialRadius = Math.min(slot.maxSafeRadius * 0.54, slot.baseRadius * initialScale);
            const initialClamped = clampPointToOrbBounds(
              slot.x,
              slot.y,
              safeBounds,
              computeOrbSafeMargin(initialRadius, Boolean(agent.name)),
            );
            anim = {
              body: createAuraPhysicsBody(agent.id, initialClamped.x, initialClamped.y, idx),
              scale: initialScale,
              energy: targetEnergyForState(agent.state, rawIn, effectiveOut),
              rgb: [...targetRgb],
              secRgb: [...targetSecRgb],
              phaseOffset: idx * 2.09,
            };
            orbStates.set(agent.id, anim);
          }

          const targetScale = targetScaleForAgent(agent.state, Boolean(agent.isFocused), hasActiveSpeaker);
          const targetAgentEnergy = targetEnergyForState(agent.state, rawIn, effectiveOut);

          if (advanceTime) {
            anim.scale = lerp(anim.scale, targetScale, 0.09);
            anim.energy = lerp(anim.energy, targetAgentEnergy, 0.16);
            for (let c = 0; c < 3; c++) {
              anim.rgb[c] = lerp(anim.rgb[c], targetRgb[c], 0.08);
              anim.secRgb[c] = lerp(anim.secRgb[c], targetSecRgb[c], 0.08);
            }
          }

          const orbBaseR = Math.min(slot.maxSafeRadius * 0.54, slot.baseRadius * anim.scale);
          if (didResize) {
            const margin = computeOrbSafeMargin(orbBaseR, Boolean(agent.name));
            const nextX =
              !reducedMotion && prevWidth > 1
                ? (anim.body.x / prevWidth) * width
                : slot.x;
            const nextY =
              !reducedMotion && prevHeight > 1
                ? (anim.body.y / prevHeight) * height
                : slot.y;
            const clamped = clampPointToOrbBounds(nextX, nextY, safeBounds, margin);
            anim.body.x = clamped.x;
            anim.body.y = clamped.y;
          }

          physicsBodies.push(anim.body);
          physicsAgents.push({
            id: agent.id,
            anchorX: slot.x,
            anchorY: slot.y,
            radius: orbBaseR,
            maxSafeRadius: slot.maxSafeRadius,
            isSpeaker: idx === speakerIndex,
            isFocused: Boolean(agent.isFocused),
            hasLabel: Boolean(agent.name),
          });

          return {
            agent,
            slot,
            anim,
            orbBaseR,
            rgb: anim.rgb.map((v) => Math.round(v)) as [number, number, number],
            secRgb: anim.secRgb.map((v) => Math.round(v)) as [number, number, number],
          };
        });

        // Advance slow organic floating motion + pairwise repulsion + speaker-peer leaning
        stepAuraPhysics({
          bodies: physicsBodies,
          agents: physicsAgents,
          bounds: safeBounds,
          timeSeconds: simTimeSeconds,
          dtSeconds: advanceTime ? dtSeconds : 0,
          reducedMotion,
        });

        // Second pass: luminous connection filaments between focus/speaker and peers
        const hub = resolvedOrbs[focusIndex] ?? resolvedOrbs[0];
        for (let i = 0; i < resolvedOrbs.length; i++) {
          if (i === focusIndex) continue;
          const peer = resolvedOrbs[i];
          const isHubSpeaking = hub.agent.state === "speaking" || hub.agent.state === "thinking";
          const strength = isHubSpeaking ? 0.34 + hub.anim.energy * 0.25 : 0.14 + smoothLevel * 0.08;
          drawFilament(
            hub.anim.body.x,
            hub.anim.body.y,
            peer.anim.body.x,
            peer.anim.body.y,
            hub.rgb,
            peer.rgb,
            strength,
            i % 2 === 0 ? 1 : -1,
            isHubSpeaking,
            reducedMotion,
            peer.anim.body.seed,
          );
        }

        // Subtle peer-to-peer gossamer ring for 3+ agents
        if (resolvedOrbs.length >= 3) {
          for (let i = 0; i < resolvedOrbs.length; i++) {
            const next = (i + 1) % resolvedOrbs.length;
            if (i === focusIndex || next === focusIndex) continue;
            drawFilament(
              resolvedOrbs[i].anim.body.x,
              resolvedOrbs[i].anim.body.y,
              resolvedOrbs[next].anim.body.x,
              resolvedOrbs[next].anim.body.y,
              resolvedOrbs[i].rgb,
              resolvedOrbs[next].rgb,
              0.09,
              1,
              false,
              reducedMotion,
              resolvedOrbs[i].anim.body.seed + resolvedOrbs[next].anim.body.seed,
            );
          }
        }

        // Third pass: draw each agent's orb + orbiting particles + sync interactive DOM overlay
        const particlesPerOrb = Math.max(6, Math.floor(particles.length / resolvedOrbs.length));
        for (let idx = 0; idx < resolvedOrbs.length; idx++) {
          const { agent, slot, anim, orbBaseR, rgb, secRgb } = resolvedOrbs[idx];
          const isError = agent.state === "error";
          const isSpeaking = agent.state === "speaking";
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
            anim.body.x,
            anim.body.y,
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
            const px = anim.body.x + Math.cos(p.angle) * orbitR;
            const py = anim.body.y + Math.sin(p.angle) * orbitR;
            const alpha =
              (0.14 + anim.energy * 0.34 + Math.sin(phase * 1.4 + p.wobble) * 0.08) *
              (isError ? 0.45 : ambientIntensity);
            ctx.fillStyle = `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.max(0.04, Math.min(0.8, alpha))})`;
            ctx.beginPath();
            ctx.arc(px, py, p.size * (0.75 + anim.energy * 0.35), 0, Math.PI * 2);
            ctx.fill();
          }

          syncOrbOverlay(agent.id, anim.body.x, anim.body.y, orbBaseR, safeBounds.bottom);
        }
      } else {
        // Single active agent OR calm standby aura when 0 agents are in the room
        const activeAgent = activePropAgents[0];
        const isStandby = propAgents !== undefined && !activeAgent;
        const singleState: VoiceState = isStandby ? "idle" : (activeAgent?.state ?? st);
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
        const singleLabel = !isStandby && activeAgent?.name ? activeAgent.name : "";
        const singleMargin = computeOrbSafeMargin(slot.baseRadius, Boolean(singleLabel));

        if (!singleBody) {
          const initialClamped = clampPointToOrbBounds(slot.x, slot.y, safeBounds, singleMargin);
          singleBody = createAuraPhysicsBody(
            activeAgent?.id ?? "single",
            initialClamped.x,
            initialClamped.y,
            0,
          );
        } else if (didResize) {
          const nextX =
            !reducedMotion && prevWidth > 1
              ? (singleBody.x / prevWidth) * width
              : slot.x;
          const nextY =
            !reducedMotion && prevHeight > 1
              ? (singleBody.y / prevHeight) * height
              : slot.y;
          const clamped = clampPointToOrbBounds(nextX, nextY, safeBounds, singleMargin);
          singleBody.x = clamped.x;
          singleBody.y = clamped.y;
        }

        stepAuraPhysics({
          bodies: [singleBody],
          agents: [
            {
              id: singleBody.id,
              anchorX: slot.x,
              anchorY: slot.y,
              radius: slot.baseRadius,
              maxSafeRadius: slot.maxSafeRadius,
              isSpeaker: singleState === "speaking" || singleState === "thinking",
              isFocused: true,
              hasLabel: Boolean(singleLabel),
            },
          ],
          bounds: safeBounds,
          timeSeconds: simTimeSeconds,
          dtSeconds: advanceTime ? dtSeconds : 0,
          reducedMotion,
        });

        const singleAmbient = isError ? 0.35 : isStandby ? 0.55 : 1;
        const singleLevel = isStandby
          ? 0.06
          : Math.max(smoothLevel, activeAgent?.audioLevel ?? 0);

        drawSingleOrb(
          singleBody.x,
          singleBody.y,
          slot.baseRadius,
          slot.maxSafeRadius,
          r1,
          g1,
          b1,
          r2,
          g2,
          b2,
          singleLevel,
          singleState,
          isStandby ? [] : spectrum,
          now,
          phase,
          64,
          singleAmbient,
        );

        // Orbiting particles reacting to amplitude
        for (const p of particles) {
          if (advanceTime && !reducedMotion) {
            p.angle += p.speed * (0.006 + (isStandby ? 0.002 : singleLevel * 0.02));
          }
          const orbitR = Math.min(
            slot.maxSafeRadius * 0.82,
            slot.baseRadius * (p.radiusOffset + 0.42 + (isStandby ? 0.06 : singleLevel * 0.28) + Math.sin(phase + p.wobble) * 0.05),
          );
          const px = singleBody.x + Math.cos(p.angle) * orbitR;
          const py = singleBody.y + Math.sin(p.angle) * orbitR;
          const alpha =
            (0.16 + (isStandby ? 0.04 : singleLevel * 0.38) + Math.sin(phase * 1.5 + p.wobble) * 0.1) *
            (isError ? 0.45 : isStandby ? 0.55 : 1);
          ctx.fillStyle = `rgba(${r1}, ${g1}, ${b1}, ${Math.max(0.04, Math.min(0.8, alpha))})`;
          ctx.beginPath();
          ctx.arc(px, py, p.size * (0.85 + (isStandby ? 0.05 : singleLevel * 0.45)), 0, Math.PI * 2);
          ctx.fill();
        }

        if (activeAgent) {
          syncOrbOverlay(activeAgent.id, singleBody.x, singleBody.y, slot.baseRadius, safeBounds.bottom);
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

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const handleOrbPointerDown = (agentId: string) => {
    clearLongPress();
    openedByLongPressRef.current = false;
    longPressTimerRef.current = window.setTimeout(() => {
      openedByLongPressRef.current = true;
      setSelectedOrbId(agentId);
      longPressTimerRef.current = null;
    }, LONG_PRESS_MS);
  };

  const handleOrbClick = (agentId: string) => {
    clearLongPress();
    if (openedByLongPressRef.current) {
      openedByLongPressRef.current = false;
      return;
    }
    setSelectedOrbId((prev) => (prev === agentId ? null : agentId));
  };

  return (
    <div className="relative h-full w-full overflow-hidden">
      <canvas
        ref={canvasRef}
        data-slot="voice-aura-canvas"
        data-aura-count={auraCount}
        aria-label="Live audio-reactive voice aura"
        className="block h-full w-full select-none"
      />

      {/* Interactive vector icon + high-contrast label + remove popover overlay synced to live orb coordinates */}
      {activeAgents.length > 0 ? (
        <div
          ref={overlayLayerRef}
          data-slot="voice-orb-overlay-layer"
          className={cn(
            "pointer-events-none absolute inset-0",
            openPopoverAgentId ? "z-20" : "z-[5]",
          )}
        >
          {activeAgents.map((agent) => {
            const isSpeaking = agent.state === "speaking";
            const isThinking = agent.state === "thinking";
            const isConnecting = agent.state === "connecting" || agent.state === "reconnecting";
            const isActiveHighlight = isSpeaking || isThinking;
            const isPopoverOpen = openPopoverAgentId === agent.id;
            const cue = orbStateCue(agent.state, isConnecting ? agent.connectElapsedText : undefined);
            const connectDetail = isConnecting
              ? [agent.connectStatus, agent.connectEtaText].filter(Boolean).join(" · ")
              : "";

            return (
              <div
                key={agent.id}
                ref={(node) => {
                  if (node) {
                    orbOverlayRefs.current.set(agent.id, node);
                  } else {
                    orbOverlayRefs.current.delete(agent.id);
                  }
                }}
                data-slot="voice-orb-overlay"
                data-agent-id={agent.id}
                data-provider={agent.provider ?? ""}
                data-orb-state={agent.state}
                style={{ opacity: 0 }}
                className="pointer-events-none absolute top-0 left-0 will-change-transform"
              >
                {/* Interactive orb centre target with crisp provider icon */}
                <button
                  type="button"
                  data-slot="voice-orb-hit"
                  data-agent-id={agent.id}
                  aria-label={`${agent.name} (${cue}). Click or hold for call options.`}
                  aria-expanded={isPopoverOpen}
                  onPointerDown={() => handleOrbPointerDown(agent.id)}
                  onPointerUp={clearLongPress}
                  onPointerCancel={clearLongPress}
                  onPointerLeave={clearLongPress}
                  onClick={() => handleOrbClick(agent.id)}
                  style={{
                    width: "var(--orb-hit-size, 96px)",
                    height: "var(--orb-hit-size, 96px)",
                  }}
                  className="pointer-events-auto flex -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-white/80"
                >
                  <span
                    data-slot="voice-orb-icon"
                    style={{
                      width: "var(--orb-badge-size, 44px)",
                      height: "var(--orb-badge-size, 44px)",
                      boxShadow: isActiveHighlight
                        ? `0 0 22px ${agent.palette.glow}, inset 0 0 0 1px rgba(255,255,255,0.28)`
                        : "0 4px 16px rgba(0, 0, 0, 0.55), inset 0 0 0 1px rgba(255,255,255,0.2)",
                    }}
                    className={cn(
                      "flex items-center justify-center rounded-full bg-zinc-950/75 backdrop-blur-md transition-transform duration-200",
                      isSpeaking ? "scale-105" : isThinking ? "scale-102" : "scale-100",
                    )}
                  >
                    {agent.provider ? (
                      <ProviderIcon
                        provider={agent.provider}
                        bare
                        size={22}
                        className="text-white drop-shadow-[0_1px_4px_rgba(0,0,0,0.85)]"
                      />
                    ) : (
                      <span className="text-sm font-bold text-white">
                        {agent.name.slice(0, 1).toUpperCase()}
                      </span>
                    )}
                  </span>
                </button>

                {/* Crisp, high-contrast agent name label + subtle state cue directly beneath orb */}
                <div
                  data-slot="voice-orb-label"
                  style={{
                    top: "var(--orb-label-offset, 74px)",
                  }}
                  className="pointer-events-none absolute left-0 flex -translate-x-1/2 flex-col items-center gap-0.5"
                >
                  <div
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold whitespace-nowrap shadow-lg backdrop-blur-md transition-colors",
                      isSpeaking
                        ? "border-white/45 bg-zinc-950/90 text-white"
                        : isThinking
                          ? "border-white/30 bg-zinc-950/85 text-zinc-50"
                          : "border-white/15 bg-zinc-950/78 text-zinc-100",
                    )}
                    style={
                      isActiveHighlight
                        ? { boxShadow: `0 0 18px ${agent.palette.glow}` }
                        : undefined
                    }
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        isSpeaking || isThinking || agent.state === "connecting" || agent.state === "reconnecting"
                          ? "animate-pulse"
                          : "",
                      )}
                      style={{
                        backgroundColor: agent.state === "reconnecting" ? "#fbbf24" : agent.palette.primary,
                        boxShadow:
                          agent.state === "reconnecting"
                            ? "0 0 8px rgba(251, 191, 36, 0.7)"
                            : `0 0 8px ${agent.palette.glow}`,
                      }}
                    />
                    <span>{agent.name}</span>
                    <span
                      data-slot="voice-orb-state-cue"
                      className={cn(
                        "rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none",
                        isSpeaking
                          ? "bg-white/20 text-white"
                          : isThinking
                            ? "bg-white/15 text-zinc-100"
                            : agent.state === "reconnecting"
                              ? "bg-amber-500/25 text-amber-200"
                              : "bg-white/8 text-zinc-300",
                      )}
                    >
                      {cue}
                    </span>
                  </div>
                  {connectDetail ? (
                    <div
                      data-slot="voice-orb-connect-status"
                      className="mt-1 max-w-[min(260px,78vw)] min-w-0 rounded-xl border border-white/12 bg-zinc-950/82 px-2.5 py-1 text-center text-[11px] leading-snug break-words text-zinc-200 shadow-lg backdrop-blur-md"
                    >
                      {connectDetail}
                    </div>
                  ) : null}
                </div>

                {/* Compact anchored popover to remove this agent from the call */}
                {isPopoverOpen && onRemoveAgent ? (
                  <div
                    role="dialog"
                    aria-label={`Manage ${agent.name}`}
                    data-slot="voice-orb-popover"
                    style={{
                      top: "calc(var(--orb-label-offset, 74px) + 34px)",
                    }}
                    className="pointer-events-auto absolute left-0 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-xl border border-white/20 bg-zinc-950/95 p-1.5 shadow-2xl backdrop-blur-xl"
                  >
                    <button
                      type="button"
                      data-slot="voice-orb-remove"
                      onClick={() => {
                        setSelectedOrbId(null);
                        onRemoveAgent(agent.id);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-red-500/20 px-2.5 py-1.5 text-xs font-semibold whitespace-nowrap text-red-200 transition hover:bg-red-500/35 hover:text-white"
                    >
                      <PhoneOff className="size-3.5" aria-hidden />
                      Remove from call
                    </button>
                    <button
                      type="button"
                      aria-label="Close orb menu"
                      onClick={() => setSelectedOrbId(null)}
                      className="inline-flex items-center justify-center rounded-lg p-1.5 text-zinc-400 transition hover:bg-white/10 hover:text-white"
                    >
                      <X className="size-3.5" aria-hidden />
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
