import { useEffect, useRef } from "react";
import type { AuraPalette, VoiceState } from "./model";

export interface VoiceAuraCanvasProps {
  state: VoiceState;
  palette: AuraPalette;
  secondaryPalettes?: readonly AuraPalette[];
  inputAnalyser: AnalyserNode | null;
  outputAnalyser: AnalyserNode | null;
  muted: boolean;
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

export function VoiceAuraCanvas({
  state,
  palette,
  secondaryPalettes = [],
  inputAnalyser,
  outputAnalyser,
  muted,
}: VoiceAuraCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef({ state, palette, secondaryPalettes, inputAnalyser, outputAnalyser, muted });
  propsRef.current = { state, palette, secondaryPalettes, inputAnalyser, outputAnalyser, muted };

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

    const particles = Array.from({ length: 32 }, (_, i) => ({
      angle: (i / 32) * Math.PI * 2,
      radiusOffset: 0.94 + (i % 7) * 0.07,
      speed: (i % 2 === 0 ? 1 : -1) * (0.11 + (i % 5) * 0.04),
      size: 1.1 + (i % 4) * 0.55,
      wobble: i * 1.17,
    }));

    const draw = (now: number) => {
      const {
        state: st,
        palette: pal,
        secondaryPalettes: peers,
        inputAnalyser: inAn,
        outputAnalyser: outAn,
        muted: isMuted,
      } = propsRef.current;

      // In error state, keep only a subtle crimson accent on the orb itself; never flood the backdrop.
      const isError = st === "error";
      const targetRgb: [number, number, number] = isError ? [220, 68, 82] : pal.rgb;
      const targetSecRgb: [number, number, number] = isError ? [127, 29, 45] : pal.secondaryRgb;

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
                : isError
                  ? 0.1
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
      const cy = height < 680 ? height * 0.4 : height * 0.44;
      const minDim = Math.min(width, height);
      // Constrain the entire aura well within the viewport so gradients always feather to 0 before any edge
      const maxSafeRadius = Math.min(cx, width - cx, cy, height - cy) * 0.94;
      const baseRadius = Math.min(minDim * 0.165, maxSafeRadius * 0.42, 130);

      // 1. Deep uniform dark console backdrop (#090a0f) — zero harsh tints or edge clipping
      ctx.fillStyle = BACKDROP_HEX;
      ctx.fillRect(0, 0, width, height);

      // 2. Wide, smooth multi-stop atmospheric bloom feathering cleanly to rgba(..., 0)
      const outerHaloR = Math.min(maxSafeRadius, baseRadius * (2.25 + smoothLevel * 0.35));
      const ambientIntensity = isError ? 0.35 : 1;
      const bloom = ctx.createRadialGradient(cx, cy, baseRadius * 0.15, cx, cy, outerHaloR);
      bloom.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${(0.22 + smoothLevel * 0.16) * ambientIntensity})`);
      bloom.addColorStop(0.24, `rgba(${r1}, ${g1}, ${b1}, ${(0.13 + smoothLevel * 0.1) * ambientIntensity})`);
      bloom.addColorStop(0.48, `rgba(${r2}, ${g2}, ${b2}, ${(0.06 + smoothLevel * 0.05) * ambientIntensity})`);
      bloom.addColorStop(0.74, `rgba(${r2}, ${g2}, ${b2}, ${(0.018 + smoothLevel * 0.015) * ambientIntensity})`);
      bloom.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
      ctx.fillStyle = bloom;
      ctx.fillRect(0, 0, width, height);

      // 3. Orbiting secondary colour halos for other joined agents in the multi-agent room
      if (peers.length > 0 && !isError) {
        const orbitDist = Math.min(maxSafeRadius * 0.52, baseRadius * (1.38 + smoothLevel * 0.18));
        for (let idx = 0; idx < peers.length; idx++) {
          const peer = peers[idx];
          const [pr, pg, pb] = peer.rgb;
          const [sr, sg, sb] = peer.secondaryRgb;
          const angle = phase * 0.45 + (idx / peers.length) * Math.PI * 2 + Math.PI * 0.25;
          const px = cx + Math.cos(angle) * orbitDist;
          const py = cy + Math.sin(angle) * orbitDist * 0.78;
          const peerHaloR = Math.min(baseRadius * 1.05, maxSafeRadius * 0.44);

          const peerGrad = ctx.createRadialGradient(px, py, 2, px, py, peerHaloR);
          peerGrad.addColorStop(0, `rgba(${pr}, ${pg}, ${pb}, ${0.26 + smoothLevel * 0.12})`);
          peerGrad.addColorStop(0.32, `rgba(${pr}, ${pg}, ${pb}, ${0.12 + smoothLevel * 0.06})`);
          peerGrad.addColorStop(0.66, `rgba(${sr}, ${sg}, ${sb}, 0.035)`);
          peerGrad.addColorStop(1, `rgba(${sr}, ${sg}, ${sb}, 0)`);
          ctx.fillStyle = peerGrad;
          ctx.beginPath();
          ctx.arc(px, py, peerHaloR, 0, Math.PI * 2);
          ctx.fill();

          // Soft satellite core dot for each peer agent
          const dotR = Math.max(3, baseRadius * 0.085);
          const dotGrad = ctx.createRadialGradient(px, py, 0, px, py, dotR * 2.4);
          dotGrad.addColorStop(0, "rgba(255, 255, 255, 0.75)");
          dotGrad.addColorStop(0.35, `rgba(${pr}, ${pg}, ${pb}, 0.65)`);
          dotGrad.addColorStop(1, `rgba(${pr}, ${pg}, ${pb}, 0)`);
          ctx.fillStyle = dotGrad;
          ctx.beginPath();
          ctx.arc(px, py, dotR * 2.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 4. State-specific outer kinetic arcs (connecting / thinking)
      if (st === "connecting" || st === "thinking") {
        const arcs = st === "thinking" ? 3 : 2;
        for (let a = 0; a < arcs; a++) {
          const arcR = baseRadius * (1.26 + a * 0.15);
          const start = phase * (a % 2 === 0 ? 1.5 : -1.2) + (a * Math.PI * 2) / arcs;
          const span = st === "thinking" ? Math.PI * 0.65 : Math.PI * 0.45;
          ctx.strokeStyle = `rgba(${a % 2 === 0 ? `${r1},${g1},${b1}` : `${r2},${g2},${b2}`}, ${0.42 - a * 0.1})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(cx, cy, arcR, start, start + span);
          ctx.stroke();
        }
      }

      // 5. Audio-reactive harmonic frequency ring
      const points = 64;
      const ringRadius = baseRadius * (1.12 + smoothLevel * 0.2);
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i <= points; i++) {
        const idx = i % points;
        const theta = (idx / points) * Math.PI * 2;
        const spec = spectrum[idx] ?? 0;
        const wave =
          Math.sin(theta * 3 + phase * 2.1) * (3.5 + smoothLevel * 11) +
          Math.cos(theta * 5 - phase * 1.6) * (2.5 + smoothLevel * 7.5) +
          spec * (st === "speaking" ? 32 : st === "listening" ? 22 : 10);
        const r = ringRadius + wave;
        const x = cx + Math.cos(theta) * r;
        const y = cy + Math.sin(theta) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      const ringGrad = ctx.createLinearGradient(cx - ringRadius, cy - ringRadius, cx + ringRadius, cy + ringRadius);
      ringGrad.addColorStop(0, `rgba(${r1}, ${g1}, ${b1}, ${(0.45 + smoothLevel * 0.38) * (isError ? 0.65 : 1)})`);
      ringGrad.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, ${(0.3 + smoothLevel * 0.35) * (isError ? 0.55 : 1)})`);
      ctx.strokeStyle = ringGrad;
      ctx.lineWidth = 1.6 + smoothLevel * 1.4;
      ctx.stroke();
      ctx.restore();

      // 6. Counter-rotating organic harmonic petal layers
      for (let layer = 0; layer < 2; layer++) {
        const dir = layer === 0 ? 1 : -1;
        const layerR = baseRadius * (0.92 + layer * 0.08 + smoothLevel * (0.13 + layer * 0.05));
        ctx.save();
        ctx.beginPath();
        for (let i = 0; i <= points; i++) {
          const idx = i % points;
          const theta = (idx / points) * Math.PI * 2;
          const spec = spectrum[(idx * 2) % points] ?? 0;
          const morph =
            Math.sin(theta * (3 + layer) + phase * 1.7 * dir) * (5 + smoothLevel * 14) +
            Math.sin(theta * (6 - layer) - phase * 1.2 * dir) * (2.5 + smoothLevel * 9) +
            spec * (st === "speaking" ? 24 : 12);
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
        fillGrad.addColorStop(0, `rgba(255, 255, 255, ${(0.2 + smoothLevel * 0.2) * (isError ? 0.6 : 1)})`);
        fillGrad.addColorStop(0.35, `rgba(${r1}, ${g1}, ${b1}, ${(0.38 - layer * 0.12 + smoothLevel * 0.2) * (isError ? 0.7 : 1)})`);
        fillGrad.addColorStop(0.72, `rgba(${r2}, ${g2}, ${b2}, ${(0.2 - layer * 0.06 + smoothLevel * 0.12) * (isError ? 0.55 : 1)})`);
        fillGrad.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
        ctx.fillStyle = fillGrad;
        ctx.fill();
        ctx.restore();
      }

      // 7. Luminous inner core orb (feathers cleanly to 0 at edge)
      const breathe = Math.sin(now * 0.0022) * 0.03;
      const coreR = baseRadius * (0.68 + breathe + smoothLevel * 0.16);
      const core = ctx.createRadialGradient(
        cx - coreR * 0.2,
        cy - coreR * 0.22,
        coreR * 0.05,
        cx,
        cy,
        coreR,
      );
      core.addColorStop(0, `rgba(255, 255, 255, ${isError ? 0.68 : 0.88 + smoothLevel * 0.12})`);
      core.addColorStop(
        0.28,
        `rgba(${Math.min(255, r1 + 55)}, ${Math.min(255, g1 + 55)}, ${Math.min(255, b1 + 55)}, ${isError ? 0.7 : 0.85})`,
      );
      core.addColorStop(0.68, `rgba(${r1}, ${g1}, ${b1}, ${isError ? 0.45 : 0.58})`);
      core.addColorStop(1, `rgba(${r2}, ${g2}, ${b2}, 0)`);
      ctx.fillStyle = core;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
      ctx.fill();

      // 8. Subtle orbiting particles reacting to amplitude
      for (const p of particles) {
        if (!reducedMotion) {
          p.angle += p.speed * (0.006 + smoothLevel * 0.02);
        }
        const orbitR = Math.min(
          maxSafeRadius * 0.82,
          baseRadius * (p.radiusOffset + 0.42 + smoothLevel * 0.28 + Math.sin(phase + p.wobble) * 0.05),
        );
        const px = cx + Math.cos(p.angle) * orbitR;
        const py = cy + Math.sin(p.angle) * orbitR;
        const alpha = (0.16 + smoothLevel * 0.38 + Math.sin(phase * 1.5 + p.wobble) * 0.1) * (isError ? 0.45 : 1);
        ctx.fillStyle = `rgba(${r1}, ${g1}, ${b1}, ${Math.max(0.04, Math.min(0.8, alpha))})`;
        ctx.beginPath();
        ctx.arc(px, py, p.size * (0.85 + smoothLevel * 0.45), 0, Math.PI * 2);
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
      className="block h-full w-full select-none"
    />
  );
}
