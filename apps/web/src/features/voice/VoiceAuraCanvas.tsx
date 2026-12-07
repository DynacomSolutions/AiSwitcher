import { useEffect, useRef } from "react";
import type { AuraPalette, VoiceState } from "./model";

export interface VoiceAuraCanvasProps {
  state: VoiceState;
  palette: AuraPalette;
  inputAnalyser: AnalyserNode | null;
  outputAnalyser: AnalyserNode | null;
  muted: boolean;
}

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

export function VoiceAuraCanvas({
  state,
  palette,
  inputAnalyser,
  outputAnalyser,
  muted,
}: VoiceAuraCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef({ state, palette, inputAnalyser, outputAnalyser, muted });
  propsRef.current = { state, palette, inputAnalyser, outputAnalyser, muted };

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

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    const freqBuffer = new Uint8Array(new ArrayBuffer(128));
    let smoothLevel = 0;
    let currentRgb: [number, number, number] = [...propsRef.current.palette.rgb];
    let currentSecRgb: [number, number, number] = [...propsRef.current.palette.secondaryRgb];
    let phase = 0;

    const particles = Array.from({ length: 36 }, (_, i) => ({
      angle: (i / 36) * Math.PI * 2,
      radiusOffset: 0.92 + (i % 7) * 0.08,
      speed: (i % 2 === 0 ? 1 : -1) * (0.12 + (i % 5) * 0.045),
      size: 1.2 + (i % 4) * 0.65,
      wobble: i * 1.17,
    }));

    const draw = (now: number) => {
      const { state: st, palette: pal, inputAnalyser: inAn, outputAnalyser: outAn, muted: isMuted } = propsRef.current;
      const targetRgb: [number, number, number] = st === "error" ? [239, 68, 68] : pal.rgb;
      const targetSecRgb: [number, number, number] = st === "error" ? [153, 27, 27] : pal.secondaryRgb;

      for (let i = 0; i < 3; i++) {
        currentRgb[i] = lerp(currentRgb[i], targetRgb[i], 0.06);
        currentSecRgb[i] = lerp(currentSecRgb[i], targetSecRgb[i], 0.06);
      }

      const [r1, g1, b1] = currentRgb.map((v) => Math.round(v));
      const [r2, g2, b2] = currentSecRgb.map((v) => Math.round(v));

      const rawIn = isMuted ? 0 : sampleLevel(inAn, freqBuffer);
      const rawOut = sampleLevel(outAn, freqBuffer);
      const activeAnalyser = st === "speaking" ? outAn : st === "listening" ? (isMuted ? null : inAn) : outAn ?? inAn;
      const spectrum = sampleSpectrum(activeAnalyser, freqBuffer, 64);

      const targetEnergy =
        st === "speaking"
          ? Math.max(0.24, rawOut * 1.35)
          : st === "listening"
            ? Math.max(0.1, rawIn * 1.25)
            : st === "thinking"
              ? 0.28
              : st === "connecting"
                ? 0.2
                : st === "error"
                  ? 0.16
                  : 0.06;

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

      const cx = width * 0.5;
      const cy = height * 0.46;
      const baseRadius = Math.min(width, height) * 0.175;

      // Deep dark ambient backdrop
      const bg = ctx.createRadialGradient(cx, cy, baseRadius * 0.2, cx, cy, Math.max(width, height) * 0.78);
      bg.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${0.14 + smoothLevel * 0.14})`);
      bg.addColorStop(0.38, `rgba(${r2}, ${g2}, ${b2}, ${0.06 + smoothLevel * 0.06})`);
      bg.addColorStop(0.75, "rgba(8, 10, 18, 0.96)");
      bg.addColorStop(1, "#05060b");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      // Soft outer atmospheric bloom
      const haloRadius = baseRadius * (2.3 + smoothLevel * 0.75);
      const halo = ctx.createRadialGradient(cx, cy, baseRadius * 0.35, cx, cy, haloRadius);
      halo.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${0.22 + smoothLevel * 0.2})`);
      halo.addColorStop(0.45, `rgba(${r2}, ${g2}, ${b2}, ${0.1 + smoothLevel * 0.1})`);
      halo.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, haloRadius, 0, Math.PI * 2);
      ctx.fill();

      // State-specific outer kinetic rings
      if (st === "connecting" || st === "thinking") {
        const arcs = st === "thinking" ? 3 : 2;
        for (let a = 0; a < arcs; a++) {
          const arcR = baseRadius * (1.28 + a * 0.16);
          const start = phase * (a % 2 === 0 ? 1.5 : -1.2) + (a * Math.PI * 2) / arcs;
          const span = st === "thinking" ? Math.PI * 0.65 : Math.PI * 0.45;
          ctx.strokeStyle = `rgba(${a % 2 === 0 ? `${r1},${g1},${b1}` : `${r2},${g2},${b2}`}, ${0.42 - a * 0.1})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(cx, cy, arcR, start, start + span);
          ctx.stroke();
        }
      }

      // Audio-reactive harmonic frequency ring
      const points = 64;
      const ringRadius = baseRadius * (1.14 + smoothLevel * 0.22);
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= points; i++) {
        const idx = i % points;
        const theta = (idx / points) * Math.PI * 2;
        const spec = spectrum[idx] ?? 0;
        const wave =
          Math.sin(theta * 3 + phase * 2.1) * (4 + smoothLevel * 12) +
          Math.cos(theta * 5 - phase * 1.6) * (3 + smoothLevel * 8) +
          spec * (st === "speaking" ? 36 : st === "listening" ? 26 : 12);
        const r = ringRadius + wave;
        const x = cx + Math.cos(theta) * r;
        const y = cy + Math.sin(theta) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      const ringGrad = ctx.createLinearGradient(cx - ringRadius, cy - ringRadius, cx + ringRadius, cy + ringRadius);
      ringGrad.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${0.5 + smoothLevel * 0.4})`);
      ringGrad.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, ${0.35 + smoothLevel * 0.4})`);
      ctx.strokeStyle = ringGrad;
      ctx.lineWidth = 1.75 + smoothLevel * 1.5;
      ctx.stroke();
      ctx.restore();

      // Secondary counter-rotating harmonic petal layer
      for (let layer = 0; layer < 2; layer++) {
        const dir = layer === 0 ? 1 : -1;
        const layerR = baseRadius * (0.94 + layer * 0.08 + smoothLevel * (0.14 + layer * 0.06));
        ctx.save();
        ctx.beginPath();
        for (let i = 0; i <= points; i++) {
          const idx = i % points;
          const theta = (idx / points) * Math.PI * 2;
          const spec = spectrum[(idx * 2) % points] ?? 0;
          const morph =
            Math.sin(theta * (3 + layer) + phase * 1.7 * dir) * (6 + smoothLevel * 16) +
            Math.sin(theta * (6 - layer) - phase * 1.2 * dir) * (3 + smoothLevel * 10) +
            spec * (st === "speaking" ? 28 : 14);
          const r = layerR + morph;
          const x = cx + Math.cos(theta) * r;
          const y = cy + Math.sin(theta) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();
        const fillGrad = ctx.createRadialGradient(
          cx - baseRadius * 0.25 * dir,
          cy - baseRadius * 0.2,
          baseRadius * 0.08,
          cx,
          cy,
          layerR * 1.25,
        );
        fillGrad.addColorStop(0, `rgba(255, 255, 255, ${0.22 + smoothLevel * 0.22})`);
        fillGrad.addColorStop(0.35, `rgba(${r1}, ${g1}, ${b1}, ${0.42 - layer * 0.14 + smoothLevel * 0.22})`);
        fillGrad.addColorStop(0.75, `rgba(${r2}, ${g2}, ${b2}, ${0.28 - layer * 0.08 + smoothLevel * 0.16})`);
        fillGrad.addColorStop(1, "rgba(0, 0, 0, 0)");
        ctx.fillStyle = fillGrad;
        ctx.fill();
        ctx.restore();
      }

      // Luminous inner core orb
      const breathe = Math.sin(now * 0.0022) * 0.03;
      const coreR = baseRadius * (0.68 + breathe + smoothLevel * 0.18);
      const core = ctx.createRadialGradient(
        cx - coreR * 0.22,
        cy - coreR * 0.25,
        coreR * 0.06,
        cx,
        cy,
        coreR,
      );
      core.addColorStop(0, `rgba(255, 255, 255, ${0.88 + smoothLevel * 0.12})`);
      core.addColorStop(0.28, `rgba(${Math.min(255, r1 + 60)}, ${Math.min(255, g1 + 60)}, ${Math.min(255, b1 + 60)}, 0.85)`);
      core.addColorStop(0.7, `rgba(${r1}, ${g1}, ${b1}, 0.65)`);
      core.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0.05)`);
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
      ctx.fill();

      // Subtle orbiting particles reacting to amplitude
      for (const p of particles) {
        if (!reducedMotion) {
          p.angle += p.speed * (0.006 + smoothLevel * 0.02);
        }
        const orbitR = baseRadius * (p.radiusOffset + 0.45 + smoothLevel * 0.32 + Math.sin(phase + p.wobble) * 0.05);
        const px = cx + Math.cos(p.angle) * orbitR;
        const py = cy + Math.sin(p.angle) * orbitR;
        const alpha = 0.18 + smoothLevel * 0.42 + Math.sin(phase * 1.5 + p.wobble) * 0.12;
        ctx.fillStyle = `rgba(${r1}, ${g1}, ${b1}, ${Math.max(0.05, Math.min(0.85, alpha))})`;
        ctx.beginPath();
        ctx.arc(px, py, p.size * (0.9 + smoothLevel * 0.5), 0, Math.PI * 2);
        ctx.fill();
      }

      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-label="Live audio-reactive voice aura"
      className="h-full w-full block select-none"
    />
  );
}
