export interface SpeakerPalette {
  id: string;
  label: string;
  hex: string;
  rgb: [number, number, number];
}

export const SPEAKER_PALETTES: readonly SpeakerPalette[] = [
  { id: "emerald", label: "Emerald", hex: "#34d399", rgb: [52, 211, 153] },
  { id: "cyan", label: "Cyan", hex: "#22d3ee", rgb: [34, 211, 238] },
  { id: "amber", label: "Amber", hex: "#fbbf24", rgb: [251, 191, 36] },
  { id: "violet", label: "Violet", hex: "#a78bfa", rgb: [167, 139, 250] },
  { id: "rose", label: "Rose", hex: "#fb7185", rgb: [251, 113, 133] },
  { id: "sky", label: "Sky", hex: "#38bdf8", rgb: [56, 189, 248] },
] as const;

export interface SpeakerIdentity {
  speakerId: string;
  speakerLabel: string;
  speakerColor: string;
  speakerIndex: number;
  paletteId: string;
  rgb: [number, number, number];
}

export interface ExtractedVoiceFeatures {
  vector: Float64Array;
  pitchHz: number;
  centroidHz: number;
  rolloffHz: number;
  melBands: number[];
  activeFrames: number;
  voicedFrames: number;
}

export interface SpeakerDiarizerOptions {
  sampleRate?: number;
  matchThreshold?: number;
  emaAlpha?: number;
  maxSpeakers?: number;
  maxBufferSamples?: number;
}

const FRAME_SIZE = 512;
const HOP_SIZE = 256;
const HALF_BINS = FRAME_SIZE / 2 + 1; // 257
const MEL_BAND_COUNT = 8;
const MIN_ACTIVE_RMS = 0.012;
const MIN_ACTIVE_FRAMES = 3;
const MIN_PITCH_HZ = 70;
const MAX_PITCH_HZ = 400;
const MIN_PITCH_CORR = 0.35;

const HANN_WINDOW = (() => {
  const w = new Float64Array(FRAME_SIZE);
  for (let i = 0; i < FRAME_SIZE; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FRAME_SIZE - 1)));
  }
  return w;
})();

function hzToMel(hz: number): number {
  return 2595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (Math.pow(10, mel / 2595) - 1);
}

const melFilterCache = new Map<number, Float64Array[]>();

function getMelFilterbank(sampleRate: number): Float64Array[] {
  const cached = melFilterCache.get(sampleRate);
  if (cached) return cached;

  const lowMel = hzToMel(80);
  const highMel = hzToMel(Math.min(7600, sampleRate / 2 - 100));
  const melPoints: number[] = [];
  for (let i = 0; i < MEL_BAND_COUNT + 2; i++) {
    melPoints.push(lowMel + ((highMel - lowMel) * i) / (MEL_BAND_COUNT + 1));
  }
  const binPoints = melPoints.map((m) =>
    Math.max(0, Math.min(HALF_BINS - 1, Math.floor(((FRAME_SIZE + 1) * melToHz(m)) / sampleRate))),
  );

  const filters: Float64Array[] = [];
  for (let b = 0; b < MEL_BAND_COUNT; b++) {
    const filter = new Float64Array(HALF_BINS);
    const left = binPoints[b];
    const center = Math.max(left + 1, binPoints[b + 1]);
    const right = Math.max(center + 1, binPoints[b + 2]);
    for (let k = left; k < center && k < HALF_BINS; k++) {
      filter[k] = (k - left) / (center - left);
    }
    for (let k = center; k <= right && k < HALF_BINS; k++) {
      filter[k] = (right - k) / (right - center);
    }
    filters.push(filter);
  }

  melFilterCache.set(sampleRate, filters);
  return filters;
}

/** In-place radix-2 Cooley-Tukey FFT for power-of-two length arrays. */
function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(angle);
    const wLenIm = Math.sin(angle);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
}

function toFloat32(samples: Float32Array | Int16Array): Float32Array {
  if (samples instanceof Float32Array) return samples;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = samples[i] / 0x8000;
  }
  return out;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function cosineDistance(a: Float64Array, b: Float64Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA * normB);
  if (denom <= 1e-12) return 1;
  return clamp(1 - dot / denom, 0, 2);
}

export function euclideanDistance(a: Float64Array, b: Float64Array): number {
  const len = Math.min(a.length, b.length);
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const d = a[i] - b[i];
    sumSq += d * d;
  }
  return Math.sqrt(sumSq);
}

/**
 * Estimates fundamental frequency (F0) on a single frame via normalized autocorrelation.
 * Returns null if the frame is unvoiced or below the periodicity threshold.
 */
function estimateFramePitch(frame: Float32Array, offset: number, sampleRate: number): number | null {
  const minLag = Math.max(2, Math.floor(sampleRate / MAX_PITCH_HZ));
  const maxLag = Math.min(FRAME_SIZE - 2, Math.ceil(sampleRate / MIN_PITCH_HZ));

  let mean = 0;
  for (let i = 0; i < FRAME_SIZE; i++) mean += frame[offset + i];
  mean /= FRAME_SIZE;

  let energy0 = 0;
  for (let i = 0; i < FRAME_SIZE; i++) {
    const s = frame[offset + i] - mean;
    energy0 += s * s;
  }
  if (energy0 <= 1e-9) return null;

  const corr = new Float64Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    let eLeft = 0;
    let eRight = 0;
    const limit = FRAME_SIZE - lag;
    for (let i = 0; i < limit; i++) {
      const a = frame[offset + i] - mean;
      const b = frame[offset + i + lag] - mean;
      sum += a * b;
      eLeft += a * a;
      eRight += b * b;
    }
    const denom = Math.sqrt(eLeft * eRight);
    corr[lag] = denom > 1e-9 ? sum / denom : 0;
  }

  let bestLag = -1;
  let bestVal = MIN_PITCH_CORR;
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const val = corr[lag];
    if (val > bestVal && val >= corr[lag - 1] && val >= corr[lag + 1]) {
      bestVal = val;
      bestLag = lag;
    }
  }
  if (bestLag < 0) return null;

  // Parabolic interpolation around the peak for finer pitch resolution
  const prev = corr[bestLag - 1];
  const peak = corr[bestLag];
  const next = corr[bestLag + 1];
  const denom = 2 * (prev - 2 * peak + next);
  const shift = Math.abs(denom) > 1e-9 ? clamp((prev - next) / denom, -0.5, 0.5) : 0;
  const refinedLag = bestLag + shift;
  return refinedLag > 0 ? sampleRate / refinedLag : null;
}

/**
 * Extracts a compact, volume-normalized 11-dimensional acoustic voice fingerprint
 * from 16 kHz PCM16 or Float32 audio:
 * - Voiced fundamental frequency (log-F0 via autocorrelation)
 * - Spectral centroid
 * - Spectral rolloff (85%)
 * - 8-band mean-normalized log-mel energy profile
 */
export function extractVoiceFeatures(
  samples: Float32Array | Int16Array,
  sampleRate = 16_000,
): ExtractedVoiceFeatures | null {
  const audio = toFloat32(samples);
  if (audio.length < FRAME_SIZE) return null;

  const filters = getMelFilterbank(sampleRate);
  const re = new Float64Array(FRAME_SIZE);
  const im = new Float64Array(FRAME_SIZE);
  const mag = new Float64Array(HALF_BINS);
  const melSums = new Float64Array(MEL_BAND_COUNT);

  const pitches: number[] = [];
  const centroids: number[] = [];
  const rolloffs: number[] = [];

  let activeFrames = 0;
  const freqPerBin = sampleRate / FRAME_SIZE;

  for (let offset = 0; offset + FRAME_SIZE <= audio.length; offset += HOP_SIZE) {
    let sumSq = 0;
    for (let i = 0; i < FRAME_SIZE; i++) {
      const s = audio[offset + i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / FRAME_SIZE);
    if (rms < MIN_ACTIVE_RMS) continue;

    activeFrames++;

    const pitch = estimateFramePitch(audio, offset, sampleRate);
    if (pitch !== null) pitches.push(pitch);

    for (let i = 0; i < FRAME_SIZE; i++) {
      re[i] = audio[offset + i] * HANN_WINDOW[i];
      im[i] = 0;
    }
    fftInPlace(re, im);

    let totalMag = 0;
    let weightedFreq = 0;
    let totalPower = 0;
    for (let k = 0; k < HALF_BINS; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      const m = Math.sqrt(p);
      mag[k] = m;
      totalMag += m;
      weightedFreq += m * k * freqPerBin;
      totalPower += p;
    }

    if (totalMag > 1e-9) {
      centroids.push(weightedFreq / totalMag);
    }

    if (totalPower > 1e-12) {
      const target = totalPower * 0.85;
      let acc = 0;
      let rolloffBin = HALF_BINS - 1;
      for (let k = 0; k < HALF_BINS; k++) {
        acc += mag[k] * mag[k];
        if (acc >= target) {
          rolloffBin = k;
          break;
        }
      }
      rolloffs.push(rolloffBin * freqPerBin);
    }

    for (let b = 0; b < MEL_BAND_COUNT; b++) {
      const filter = filters[b];
      let bandEnergy = 0;
      for (let k = 0; k < HALF_BINS; k++) {
        const w = filter[k];
        if (w > 0) bandEnergy += w * mag[k] * mag[k];
      }
      melSums[b] += Math.log(bandEnergy + 1e-8);
    }
  }

  if (activeFrames < MIN_ACTIVE_FRAMES) return null;

  const pitchHz = pitches.length > 0 ? median(pitches) : 0;
  const centroidHz = centroids.length > 0 ? median(centroids) : 1400;
  const rolloffHz = rolloffs.length > 0 ? median(rolloffs) : 2800;

  const melMeans: number[] = [];
  let melAvg = 0;
  for (let b = 0; b < MEL_BAND_COUNT; b++) {
    const val = melSums[b] / activeFrames;
    melMeans.push(val);
    melAvg += val;
  }
  melAvg /= MEL_BAND_COUNT;

  // Mean-subtracted and std-scaled log-mel profile is invariant to microphone gain
  let melVar = 0;
  const centeredMel = melMeans.map((v) => v - melAvg);
  for (let b = 0; b < MEL_BAND_COUNT; b++) melVar += centeredMel[b] * centeredMel[b];
  const melStd = Math.sqrt(melVar / MEL_BAND_COUNT);
  const normMel = centeredMel.map((v) => (melStd > 1e-6 ? v / melStd : 0));

  const pitchFeature = pitchHz > 0 ? Math.log2(clamp(pitchHz, 65, 450) / 160) : 0;
  const centroidFeature = Math.log2(clamp(centroidHz, 200, 6000) / 1400);
  const rolloffFeature = Math.log2(clamp(rolloffHz, 400, 7500) / 2800);

  const vector = new Float64Array(3 + MEL_BAND_COUNT);
  vector[0] = pitchFeature * 2.0;
  vector[1] = centroidFeature * 1.0;
  vector[2] = rolloffFeature * 0.7;
  for (let b = 0; b < MEL_BAND_COUNT; b++) {
    vector[3 + b] = normMel[b] * 0.35;
  }

  return {
    vector,
    pitchHz,
    centroidHz,
    rolloffHz,
    melBands: normMel,
    activeFrames,
    voicedFrames: pitches.length,
  };
}

interface EnrolledSpeaker {
  identity: SpeakerIdentity;
  centroid: Float64Array;
  sampleCount: number;
}

export function buildSpeakerIdentity(index: number): SpeakerIdentity {
  const palette = SPEAKER_PALETTES[index % SPEAKER_PALETTES.length];
  return {
    speakerId: `speaker-${index + 1}`,
    speakerLabel: index === 0 ? "You" : `Speaker ${index + 1}`,
    speakerColor: palette.hex,
    speakerIndex: index,
    paletteId: palette.id,
    rgb: palette.rgb,
  };
}

export class VoiceSpeakerDiarizer {
  private readonly sampleRate: number;
  private readonly matchThreshold: number;
  private readonly emaAlpha: number;
  private readonly maxSpeakers: number;
  private readonly maxBufferSamples: number;

  private enrolled: EnrolledSpeaker[] = [];
  private lastSpeaker: SpeakerIdentity | null = null;
  private turnChunks: Float32Array[] = [];
  private turnSampleCount = 0;

  constructor(opts: SpeakerDiarizerOptions = {}) {
    this.sampleRate = opts.sampleRate ?? 16_000;
    this.matchThreshold = opts.matchThreshold ?? 0.85;
    this.emaAlpha = opts.emaAlpha ?? 0.25;
    this.maxSpeakers = opts.maxSpeakers ?? 8;
    this.maxBufferSamples = opts.maxBufferSamples ?? this.sampleRate * 5;
  }

  /** Appends a 16 kHz audio chunk to the current user turn buffer (bounded rolling window). */
  pushAudio(chunk: Float32Array | Int16Array): void {
    if (chunk.length === 0) return;
    const f32 = chunk instanceof Float32Array ? new Float32Array(chunk) : toFloat32(chunk);
    this.turnChunks.push(f32);
    this.turnSampleCount += f32.length;

    while (this.turnSampleCount > this.maxBufferSamples && this.turnChunks.length > 1) {
      const removed = this.turnChunks.shift();
      if (removed) this.turnSampleCount -= removed.length;
    }
  }

  /** Clears buffered turn audio without discarding enrolled speaker centroids. */
  clearTurnBuffer(): void {
    this.turnChunks = [];
    this.turnSampleCount = 0;
  }

  /** Classifies the accumulated audio for the current turn and clears the turn buffer. */
  classifyCurrentTurn(): SpeakerIdentity {
    if (this.turnSampleCount === 0) {
      return this.lastSpeaker ?? buildSpeakerIdentity(0);
    }
    const combined = new Float32Array(this.turnSampleCount);
    let offset = 0;
    for (const chunk of this.turnChunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    this.clearTurnBuffer();
    return this.classifySamples(combined);
  }

  /** Classifies a standalone 16 kHz audio clip against enrolled speakers in this session. */
  classifySamples(samples: Float32Array | Int16Array): SpeakerIdentity {
    const features = extractVoiceFeatures(samples, this.sampleRate);
    if (!features) {
      return this.lastSpeaker ?? buildSpeakerIdentity(0);
    }

    if (this.enrolled.length === 0) {
      const identity = buildSpeakerIdentity(0);
      this.enrolled.push({
        identity,
        centroid: new Float64Array(features.vector),
        sampleCount: 1,
      });
      this.lastSpeaker = identity;
      return identity;
    }

    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < this.enrolled.length; i++) {
      const dist = euclideanDistance(features.vector, this.enrolled[i].centroid);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }

    if (bestDist <= this.matchThreshold || this.enrolled.length >= this.maxSpeakers) {
      const matched = this.enrolled[bestIdx];
      const alpha = this.emaAlpha;
      const centroid = matched.centroid;
      for (let i = 0; i < centroid.length; i++) {
        centroid[i] = (1 - alpha) * centroid[i] + alpha * features.vector[i];
      }
      matched.sampleCount++;
      this.lastSpeaker = matched.identity;
      return matched.identity;
    }

    const identity = buildSpeakerIdentity(this.enrolled.length);
    this.enrolled.push({
      identity,
      centroid: new Float64Array(features.vector),
      sampleCount: 1,
    });
    this.lastSpeaker = identity;
    return identity;
  }

  getSpeakers(): readonly SpeakerIdentity[] {
    return this.enrolled.map((e) => e.identity);
  }

  /** Resets all enrolled speaker centroids and buffered audio (called on call end). */
  reset(): void {
    this.enrolled = [];
    this.lastSpeaker = null;
    this.clearTurnBuffer();
  }
}
