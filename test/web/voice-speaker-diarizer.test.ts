import { describe, expect, test } from "bun:test";

import {
  cosineDistance,
  extractVoiceFeatures,
  SPEAKER_PALETTES,
  VoiceSpeakerDiarizer,
} from "../../apps/web/src/features/voice/speaker-diarizer";

const SAMPLE_RATE = 16_000;

/**
 * Synthesizes a voiced speech-like clip using a harmonic glottal pulse train
 * shaped by three vocal-tract formant resonances (F1, F2, F3).
 */
function synthesizeVoicePcm16(opts: {
  f0Hz: number;
  formants: [number, number, number];
  durationSec?: number;
  gain?: number;
  vibratoHz?: number;
}): Int16Array {
  const durationSec = opts.durationSec ?? 0.6;
  const gain = opts.gain ?? 0.6;
  const vibratoHz = opts.vibratoHz ?? 4.5;
  const length = Math.floor(SAMPLE_RATE * durationSec);
  const floatBuf = new Float32Array(length);
  const [f1, f2, f3] = opts.formants;

  const maxHarmonic = Math.min(28, Math.floor((SAMPLE_RATE / 2 - 200) / opts.f0Hz));
  const harmonicWeights = new Float64Array(maxHarmonic + 1);
  for (let h = 1; h <= maxHarmonic; h++) {
    const freq = h * opts.f0Hz;
    // Glottal rolloff (-6 dB/octave) multiplied by three Gaussian formant envelopes
    const rolloff = 1 / Math.pow(h, 0.75);
    const r1 = Math.exp(-0.5 * Math.pow((freq - f1) / 140, 2));
    const r2 = 0.75 * Math.exp(-0.5 * Math.pow((freq - f2) / 220, 2));
    const r3 = 0.45 * Math.exp(-0.5 * Math.pow((freq - f3) / 320, 2));
    harmonicWeights[h] = rolloff * (0.18 + r1 + r2 + r3);
  }

  let peak = 0;
  for (let i = 0; i < length; i++) {
    const t = i / SAMPLE_RATE;
    // Smooth amplitude envelope to mimic a spoken syllable
    const env = Math.sin((Math.PI * i) / length);
    const f0 = opts.f0Hz * (1 + 0.015 * Math.sin(2 * Math.PI * vibratoHz * t));
    let sample = 0;
    for (let h = 1; h <= maxHarmonic; h++) {
      sample += harmonicWeights[h] * Math.sin(2 * Math.PI * h * f0 * t);
    }
    const val = sample * (0.35 + 0.65 * env);
    floatBuf[i] = val;
    if (Math.abs(val) > peak) peak = Math.abs(val);
  }

  const pcm = new Int16Array(length);
  const scale = peak > 1e-6 ? (gain * 0x7fff) / peak : 0;
  for (let i = 0; i < length; i++) {
    pcm[i] = Math.max(-0x8000, Math.min(0x7fff, Math.round(floatBuf[i] * scale)));
  }
  return pcm;
}

describe("VoiceSpeakerDiarizer (local acoustic multi-speaker classifier)", () => {
  const speakerAFormants: [number, number, number] = [480, 1250, 2350];
  const speakerBFormants: [number, number, number] = [820, 2250, 3450];
  const speakerCFormants: [number, number, number] = [640, 1720, 2850];

  test("extractVoiceFeatures accurately estimates pitch and separates distinct vocal tracts", () => {
    const lowClip = synthesizeVoicePcm16({ f0Hz: 112, formants: speakerAFormants });
    const highClip = synthesizeVoicePcm16({ f0Hz: 232, formants: speakerBFormants });

    const lowFeat = extractVoiceFeatures(lowClip, SAMPLE_RATE);
    const highFeat = extractVoiceFeatures(highClip, SAMPLE_RATE);

    expect(lowFeat).not.toBeNull();
    expect(highFeat).not.toBeNull();
    expect(lowFeat!.pitchHz).toBeGreaterThan(100);
    expect(lowFeat!.pitchHz).toBeLessThan(125);
    expect(highFeat!.pitchHz).toBeGreaterThan(215);
    expect(highFeat!.pitchHz).toBeLessThan(250);
    expect(highFeat!.centroidHz).toBeGreaterThan(lowFeat!.centroidHz);
    expect(lowFeat!.melBands).toHaveLength(8);
    expect(cosineDistance(lowFeat!.vector, highFeat!.vector)).toBeGreaterThan(0.35);
  });

  test("keeps same voice as Speaker 1 (You) across volume and slight pitch changes", () => {
    const diarizer = new VoiceSpeakerDiarizer({ sampleRate: SAMPLE_RATE });

    const turn1 = synthesizeVoicePcm16({ f0Hz: 115, formants: speakerAFormants, gain: 0.7 });
    const turn2 = synthesizeVoicePcm16({ f0Hz: 118, formants: [500, 1290, 2380], gain: 0.3 });
    const turn3 = synthesizeVoicePcm16({ f0Hz: 111, formants: [470, 1220, 2310], gain: 0.85 });

    const s1 = diarizer.classifySamples(turn1);
    const s2 = diarizer.classifySamples(turn2);
    const s3 = diarizer.classifySamples(turn3);

    expect(s1.speakerId).toBe("speaker-1");
    expect(s1.speakerLabel).toBe("You");
    expect(s1.speakerColor).toBe(SPEAKER_PALETTES[0].hex);

    expect(s2.speakerId).toBe("speaker-1");
    expect(s2.speakerLabel).toBe("You");
    expect(s2.speakerColor).toBe(s1.speakerColor);

    expect(s3.speakerId).toBe("speaker-1");
    expect(diarizer.getSpeakers()).toHaveLength(1);
  });

  test("separates distinct voices into Speaker 2 and Speaker 3 with distinct colours and recalls earlier speakers", () => {
    const diarizer = new VoiceSpeakerDiarizer({ sampleRate: SAMPLE_RATE });

    const aliceTurn1 = synthesizeVoicePcm16({ f0Hz: 114, formants: speakerAFormants });
    const bobTurn1 = synthesizeVoicePcm16({ f0Hz: 235, formants: speakerBFormants });
    const aliceTurn2 = synthesizeVoicePcm16({ f0Hz: 117, formants: [495, 1270, 2360] });
    const bobTurn2 = synthesizeVoicePcm16({ f0Hz: 229, formants: [805, 2210, 3410] });
    const carolTurn1 = synthesizeVoicePcm16({ f0Hz: 165, formants: speakerCFormants });

    const a1 = diarizer.classifySamples(aliceTurn1);
    const b1 = diarizer.classifySamples(bobTurn1);
    const a2 = diarizer.classifySamples(aliceTurn2);
    const b2 = diarizer.classifySamples(bobTurn2);
    const c1 = diarizer.classifySamples(carolTurn1);

    expect(a1.speakerId).toBe("speaker-1");
    expect(a1.speakerLabel).toBe("You");

    expect(b1.speakerId).toBe("speaker-2");
    expect(b1.speakerLabel).toBe("Speaker 2");
    expect(b1.speakerColor).not.toBe(a1.speakerColor);

    expect(a2.speakerId).toBe("speaker-1");
    expect(a2.speakerColor).toBe(a1.speakerColor);

    expect(b2.speakerId).toBe("speaker-2");
    expect(b2.speakerColor).toBe(b1.speakerColor);

    expect(c1.speakerId).toBe("speaker-3");
    expect(c1.speakerLabel).toBe("Speaker 3");
    expect(new Set([a1.speakerColor, b1.speakerColor, c1.speakerColor]).size).toBe(3);
    expect(diarizer.getSpeakers()).toHaveLength(3);
  });

  test("streaming pushAudio + classifyCurrentTurn clears turn buffer between turns", () => {
    const diarizer = new VoiceSpeakerDiarizer({ sampleRate: SAMPLE_RATE });
    const clipA = synthesizeVoicePcm16({ f0Hz: 112, formants: speakerAFormants });
    const clipB = synthesizeVoicePcm16({ f0Hz: 238, formants: speakerBFormants });

    // Stream Speaker A in 1024-sample chunks
    for (let i = 0; i < clipA.length; i += 1024) {
      diarizer.pushAudio(clipA.subarray(i, Math.min(clipA.length, i + 1024)));
    }
    const first = diarizer.classifyCurrentTurn();
    expect(first.speakerId).toBe("speaker-1");

    // Stream Speaker B in chunks
    for (let i = 0; i < clipB.length; i += 1024) {
      diarizer.pushAudio(clipB.subarray(i, Math.min(clipB.length, i + 1024)));
    }
    const second = diarizer.classifyCurrentTurn();
    expect(second.speakerId).toBe("speaker-2");
    expect(second.speakerColor).not.toBe(first.speakerColor);
  });

  test("reset clears enrolled speakers so a new call starts fresh at Speaker 1 (You)", () => {
    const diarizer = new VoiceSpeakerDiarizer({ sampleRate: SAMPLE_RATE });
    const clipA = synthesizeVoicePcm16({ f0Hz: 112, formants: speakerAFormants });
    const clipB = synthesizeVoicePcm16({ f0Hz: 238, formants: speakerBFormants });

    diarizer.classifySamples(clipA);
    const second = diarizer.classifySamples(clipB);
    expect(second.speakerId).toBe("speaker-2");
    expect(diarizer.getSpeakers()).toHaveLength(2);

    diarizer.reset();
    expect(diarizer.getSpeakers()).toHaveLength(0);

    // After reset, clipB is now the first speaker in the new call
    const fresh = diarizer.classifySamples(clipB);
    expect(fresh.speakerId).toBe("speaker-1");
    expect(fresh.speakerLabel).toBe("You");
    expect(fresh.speakerColor).toBe(SPEAKER_PALETTES[0].hex);
  });

  test("silent or very short audio falls back cleanly without enrolling bogus speakers", () => {
    const diarizer = new VoiceSpeakerDiarizer({ sampleRate: SAMPLE_RATE });
    const silence = new Int16Array(4096);
    const fallback = diarizer.classifySamples(silence);
    expect(fallback.speakerId).toBe("speaker-1");
    expect(fallback.speakerLabel).toBe("You");
    expect(diarizer.getSpeakers()).toHaveLength(0);
  });
});
