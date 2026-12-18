import type { VoiceState } from "./model";

export interface ThinkingRipple {
  /** Normalized progression in [0, 1) from inner core outward. */
  progress: number;
  /** Radius in CSS pixels. */
  radius: number;
  /** Stroke opacity in [0, 1]. */
  alpha: number;
  /** Stroke width in CSS pixels. */
  lineWidth: number;
}

export interface SpeakingVisualiserBar {
  /** Angle in radians around the orb perimeter. */
  angle: number;
  /** Start radius on the orb perimeter in CSS pixels. */
  innerRadius: number;
  /** End radius extending outward in CSS pixels. */
  outerRadius: number;
  /** Outward bar length in CSS pixels. */
  length: number;
  /** Stroke opacity in [0, 1]. */
  alpha: number;
}

export interface TimeDomainAnalyserLike {
  getByteTimeDomainData(array: Uint8Array<ArrayBuffer>): void;
}

/**
 * Compute normalized time-domain RMS audio level in [0, 1] from an AnalyserNode.
 */
export function sampleAudioRms(
  analyser: TimeDomainAnalyserLike | null,
  timeBuffer: Uint8Array<ArrayBuffer>,
): number {
  if (!analyser) return 0;
  analyser.getByteTimeDomainData(timeBuffer);
  let sumSq = 0;
  const len = timeBuffer.length;
  if (len === 0) return 0;
  for (let i = 0; i < len; i++) {
    const centered = (timeBuffer[i] - 128) / 128;
    sumSq += centered * centered;
  }
  const rms = Math.sqrt(sumSq / len);
  // Speech RMS typically sits in 0.03..0.28; scale gently into [0, 1].
  return Math.min(1, rms * 3.4);
}

/**
 * Concentric expanding ripples radiating through and around the orb while thinking.
 */
export function computeThinkingRipples(
  phase: number,
  baseRadius: number,
  maxSafeRadius: number,
  count = 4,
): ThinkingRipple[] {
  const safeCount = Math.max(1, Math.floor(count));
  const r = Math.max(12, baseRadius);
  const startR = r * 0.42;
  const endR = Math.max(startR + 14, Math.min(maxSafeRadius * 0.96, r * 1.82));
  const ripples: ThinkingRipple[] = [];

  for (let i = 0; i < safeCount; i++) {
    const raw = (phase * 0.36 + i / safeCount) % 1;
    const progress = raw < 0 ? raw + 1 : raw;
    // Ease-out expansion so waves glide briskly through the core and settle outward
    const eased = 1 - (1 - progress) * (1 - progress);
    const radius = startR + (endR - startR) * eased;
    const envelope = Math.sin(progress * Math.PI);
    const alpha = Math.max(0.06, Math.min(0.88, envelope * 0.82));
    const lineWidth = Math.max(1.1, 2.8 - progress * 1.5);
    ripples.push({ progress, radius, alpha, lineWidth });
  }

  return ripples;
}

/**
 * Radial audio-reactive visualiser bars extending outward from the orb perimeter
 * while speaking, driven dynamically by live output audio level and FFT spectrum.
 */
export function computeSpeakingVisualiserBars(opts: {
  barCount: number;
  baseRadius: number;
  maxSafeRadius: number;
  audioLevel: number;
  spectrum: readonly number[];
  phase: number;
}): SpeakingVisualiserBar[] {
  const count = Math.max(8, Math.floor(opts.barCount));
  const r = Math.max(12, opts.baseRadius);
  const innerRadius = r * 0.98;
  const clampedLevel = Math.max(0, Math.min(1, Number.isFinite(opts.audioLevel) ? opts.audioLevel : 0));
  const headroom = Math.max(10, opts.maxSafeRadius - innerRadius - 4);
  const maxBarLen = Math.min(r * 0.72, headroom);
  const bars: SpeakingVisualiserBar[] = [];

  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const specRaw = opts.spectrum.length > 0 ? opts.spectrum[i % opts.spectrum.length] ?? 0 : 0;
    const spec = Math.max(0, Math.min(1, Number.isFinite(specRaw) ? specRaw : 0));
    const waveA = 0.58 + 0.42 * Math.sin(angle * 3 + opts.phase * 4.2);
    const waveB = 0.72 + 0.28 * Math.cos(angle * 5 - opts.phase * 3.1);
    const energy = Math.min(1, 0.16 + clampedLevel * 0.68 + spec * 0.52);
    const length = Math.max(4, maxBarLen * energy * waveA * waveB);
    const alpha = Math.max(0.32, Math.min(0.95, 0.38 + energy * 0.55));
    bars.push({
      angle,
      innerRadius,
      outerRadius: innerRadius + length,
      length,
      alpha,
    });
  }

  return bars;
}

export function orbStateCue(state: VoiceState, elapsedText?: string): string {
  switch (state) {
    case "speaking":
      return "Speaking";
    case "thinking":
      return "Thinking";
    case "connecting":
      return elapsedText ? `Connecting · ${elapsedText}` : "Connecting";
    case "reconnecting":
      return elapsedText ? `Reconnecting… · ${elapsedText}` : "Reconnecting…";
    case "listening":
      return "Listening";
    case "error":
      return "Error";
    default:
      return "Standby";
  }
}
