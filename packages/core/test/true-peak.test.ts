import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CEILING_DBTP,
  LOUDNESS_TARGETS_LUFS,
  TRUE_PEAK_OVERSAMPLE,
  TRUE_PEAK_TAPS_PER_PHASE,
  TruePeakMeter,
  fromDb,
  planLoudnessExport,
  toDb,
} from '../src/dsp/true-peak.ts';

/** Runs a whole buffer through a fresh meter. */
function measure(planar: readonly Float32Array[], blockFrames = 4096) {
  const meter = new TruePeakMeter(planar.length);
  const frames = planar[0]!.length;
  for (let start = 0; start < frames; start += blockFrames) {
    const n = Math.min(blockFrames, frames - start);
    meter.push(
      planar.map((p) => p.subarray(start, start + n)),
      n,
    );
  }
  return meter.result();
}

/**
 * The analytic oracle: the continuous peak of a sum of sinusoids, from the formula
 * itself on a 256x grid. Independent of the meter — it never touches the filter — so
 * a test against it cannot pass by agreeing with the implementation's own arithmetic.
 */
function continuousPeak(tones: readonly [number, number, number][], frames: number, skip: number): number {
  const at = (t: number) => tones.reduce((a, [f, amp, ph]) => a + amp * Math.sin(2 * Math.PI * f * t + ph), 0);
  let peak = 0;
  for (let n = skip; n < frames; n++) {
    for (let s = 0; s < 256; s++) peak = Math.max(peak, Math.abs(at(n + s / 256)));
  }
  return peak;
}

function synth(tones: readonly [number, number, number][], frames: number): Float32Array {
  const out = new Float32Array(frames);
  for (let n = 0; n < frames; n++) {
    let v = 0;
    for (const [f, amp, ph] of tones) v += amp * Math.sin(2 * Math.PI * f * n + ph);
    out[n] = v;
  }
  return out;
}

describe('the interpolation filter', () => {
  it('passes an impulse at exactly unity, because arm 0 is the input itself', () => {
    const x = new Float32Array(512);
    x[200] = 1;
    const r = measure([x]);
    // Not "close to" 1: an odd prototype puts the centre tap on a sample, so arm 0
    // is a pure delay. Any drift here means the polyphase split has moved.
    expect(r.truePeak).toBe(1);
    expect(r.samplePeak).toBe(1);
  });

  it('reports a constant as exactly itself, because every arm sums to one', () => {
    const x = new Float32Array(4096).fill(0.5);
    const r = measure([x]);
    expect(r.truePeak).toBeCloseTo(0.5, 12);
  });

  it('does not invent a peak from its own warm-up', () => {
    // A hard step to DC rings an FIR fed from zeros. Before the warm-up gate this
    // read 0.559 — a phantom +0.97 dB. ffmpeg reports exactly 0.5 for this file.
    const x = new Float32Array(2048).fill(0.5);
    const r = measure([x]);
    expect(toDb(r.truePeak)).toBeCloseTo(-6.0206, 3);
  });

  it('has a 4x oversampling grid and an odd prototype', () => {
    expect(TRUE_PEAK_OVERSAMPLE).toBe(4);
    const prototypeTaps = TRUE_PEAK_OVERSAMPLE * (TRUE_PEAK_TAPS_PER_PHASE - 1) + 1;
    expect(prototypeTaps % 2).toBe(1);
  });
});

describe('inter-sample peaks', () => {
  it('finds the worst case the samples hide completely', () => {
    // A full-scale sine at fs/4 phased so every sample lands on +-1/sqrt(2): the
    // sample peak is -3.01 dBFS and the true peak is 0 dBFS. A meter that reports
    // -3 here is measuring the wrong thing. ffmpeg agrees at 0.0 dBFS.
    const n = 8192;
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = Math.sin((Math.PI * i) / 2 + Math.PI / 4);
    const r = measure([x]);
    expect(toDb(r.samplePeak)).toBeCloseTo(-3.0103, 3);
    expect(toDb(r.truePeak)).toBeCloseTo(0, 2);
  });

  it('tracks the analytic continuous peak through the filter band', () => {
    const tones: [number, number, number][] = [
      [0.17, 0.4, 0.3],
      [0.26, 0.35, 1.1],
      [0.31, 0.3, 2.4],
    ];
    const frames = 2048;
    const x = synth(tones, frames);
    const r = measure([x]);
    const oracle = continuousPeak(tones, frames, TRUE_PEAK_TAPS_PER_PHASE);
    // Within 0.05 dB of a value computed from the waveform's own formula.
    expect(toDb(r.truePeak)).toBeCloseTo(toDb(oracle), 1);
    expect(toDb(r.truePeak) - toDb(oracle)).toBeLessThan(0.05);
    // And the whole point: the samples alone are 0.4 dB short of the truth here.
    expect(toDb(oracle) - toDb(r.samplePeak)).toBeGreaterThan(0.4);
  });

  it('comes in under the truth near Nyquist, which is the 4x grid and not a bug', () => {
    // Documented limit, pinned so nobody "fixes" the filter for it: content packed
    // into 0.38-0.48 fs reads about 1.2 dB low, because the half-sample arm of a
    // signal at Nyquist is genuinely zero. Raising the oversampling is the only fix.
    const tones: [number, number, number][] = [
      [0.38, 0.4, 0.3],
      [0.44, 0.35, 1.1],
      [0.48, 0.3, 2.4],
    ];
    const frames = 1200;
    const x = synth(tones, frames);
    const r = measure([x]);
    const oracle = continuousPeak(tones, frames, TRUE_PEAK_TAPS_PER_PHASE);
    const shortfall = toDb(oracle) - toDb(r.truePeak);
    expect(shortfall).toBeGreaterThan(0.5);
    expect(shortfall).toBeLessThan(2);
  });

  it('never reports below the samples it was given', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      let s = seed * 2654435761;
      const x = new Float32Array(4096);
      for (let i = 0; i < x.length; i++) {
        s = (s * 1103515245 + 12345) & 0x7fff_ffff;
        x[i] = (s / 0x3fff_ffff - 1) * 0.8;
      }
      const r = measure([x]);
      expect(r.truePeak).toBeGreaterThanOrEqual(r.samplePeak);
    }
  });
});

describe('streaming and channels', () => {
  it('gives the same answer whatever the block size', () => {
    const tones: [number, number, number][] = [
      [0.07, 0.5, 0.2],
      [0.23, 0.4, 1.9],
    ];
    const x = synth(tones, 3000);
    const reference = measure([x], 3000);
    for (const block of [1, 2, 7, 97, 1024, 2999]) {
      const r = measure([x], block);
      expect(r.truePeak).toBeCloseTo(reference.truePeak, 12);
      expect(r.samplePeak).toBe(reference.samplePeak);
    }
  });

  it('reports the loudest channel', () => {
    // 0.125 and 0.5 are exact in float32, so the tolerance here measures the meter
    // rather than the storage of the test's own constants.
    const quiet = new Float32Array(2048).fill(0.125);
    const loud = new Float32Array(2048).fill(0.5);
    expect(measure([quiet, loud]).truePeak).toBeCloseTo(0.5, 10);
    expect(measure([loud, quiet]).truePeak).toBeCloseTo(0.5, 10);
  });

  it('keeps each channel history separate', () => {
    // One history shared across channels contaminates each channel's window with the
    // other's samples, and it does so only at block boundaries — so the symptom is
    // that a stereo measurement starts depending on the block size. Two impulses do
    // NOT catch this (the max is 1 either way): the channels have to differ in a way
    // that interleaving changes, which is why these are tones an octave and a half
    // apart at different levels.
    const low = synth([[0.03, 0.5, 0.1]], 3000);
    const high = synth([[0.29, 0.3, 2.2]], 3000);
    const whole = measure([low, high], 3000);
    for (const block of [1, 2, 7, 512]) {
      const r = measure([low, high], block);
      expect(r.truePeak).toBeCloseTo(whole.truePeak, 12);
    }
    // And the pair must read as the louder channel alone, not as a mixture of both.
    expect(whole.truePeak).toBeCloseTo(measure([low], 3000).truePeak, 12);
  });

  it('measures nothing from an empty push', () => {
    const meter = new TruePeakMeter(1);
    meter.push([new Float32Array(16)], 0);
    expect(meter.result()).toEqual({ truePeak: 0, samplePeak: 0, hadNonFiniteInput: false });
  });

  it('refuses a bad channel count or frame count', () => {
    expect(() => new TruePeakMeter(0)).toThrow(RangeError);
    expect(() => new TruePeakMeter(1.5)).toThrow(RangeError);
    expect(() => new TruePeakMeter(1).push([new Float32Array(4)], -1)).toThrow(RangeError);
    expect(() => new TruePeakMeter(2).push([new Float32Array(4)], 4)).toThrow(RangeError);
  });
});

describe('non-finite input', () => {
  it('treats NaN and Infinity as silence and says so', () => {
    const x = new Float32Array(2048).fill(0.25);
    x[100] = Number.NaN;
    x[900] = Number.POSITIVE_INFINITY;
    const r = measure([x]);
    expect(r.hadNonFiniteInput).toBe(true);
    // The whole result must stay finite: one NaN in the FIR history would poison
    // every later output.
    expect(Number.isFinite(r.truePeak)).toBe(true);
    expect(Number.isFinite(r.samplePeak)).toBe(true);
    expect(r.samplePeak).toBeCloseTo(0.25, 6);
  });

  it('is quiet about ordinary audio', () => {
    expect(measure([synth([[0.1, 0.5, 0]], 1024)]).hadNonFiniteInput).toBe(false);
  });
});

describe('toDb / fromDb', () => {
  it('maps silence to -Infinity rather than NaN', () => {
    expect(toDb(0)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('round-trips', () => {
    for (const db of [-60, -14, -1, 0, 3.5]) expect(toDb(fromDb(db))).toBeCloseTo(db, 10);
  });

  it('puts full scale at 0 dB', () => {
    expect(toDb(1)).toBe(0);
    expect(fromDb(0)).toBe(1);
  });
});

describe('planLoudnessExport', () => {
  it('reaches the target when the ceiling allows it', () => {
    const plan = planLoudnessExport({ integratedLufs: -24, truePeak: 0.1, targetLufs: -14 });
    expect(plan.limitedBy).toBe('target');
    expect(plan.achievedLufs).toBeCloseTo(-14, 10);
    expect(plan.shortfallLu).toBe(0);
    expect(toDb(plan.gain)).toBeCloseTo(10, 10);
  });

  it('stops at the ceiling and reports the shortfall rather than clipping', () => {
    const plan = planLoudnessExport({ integratedLufs: -20, truePeak: 1, targetLufs: -14 });
    expect(plan.limitedBy).toBe('ceiling');
    expect(plan.achievedDbtp).toBeCloseTo(DEFAULT_CEILING_DBTP, 10);
    expect(plan.achievedLufs).toBeCloseTo(-21, 10);
    expect(plan.shortfallLu).toBeCloseTo(7, 10);
  });

  it('leaves a mix alone when it already meets both constraints', () => {
    const plan = planLoudnessExport({ integratedLufs: -14, truePeak: fromDb(-3), targetLufs: -14 });
    expect(plan.gain).toBe(1);
    expect(plan.limitedBy).toBe('none');
  });

  it('with no target, applies the ceiling and never boosts', () => {
    const quiet = planLoudnessExport({ integratedLufs: -40, truePeak: 0.01, targetLufs: null });
    expect(quiet.gain).toBe(1);
    expect(quiet.limitedBy).toBe('none');
    expect(quiet.achievedLufs).toBeCloseTo(-40, 10);

    const hot = planLoudnessExport({ integratedLufs: -6, truePeak: fromDb(2), targetLufs: null });
    expect(hot.limitedBy).toBe('ceiling');
    expect(hot.achievedDbtp).toBeCloseTo(-1, 10);
    expect(hot.achievedLufs).toBeCloseTo(-9, 10);
  });

  it('applies the ceiling alone when loudness could not be measured', () => {
    const plan = planLoudnessExport({ integratedLufs: null, truePeak: fromDb(3), targetLufs: -14 });
    expect(plan.achievedLufs).toBeNull();
    expect(plan.limitedBy).toBe('ceiling');
    expect(plan.achievedDbtp).toBeCloseTo(-1, 10);
    expect(plan.shortfallLu).toBe(0);
  });

  it('leaves silence alone', () => {
    const plan = planLoudnessExport({ integratedLufs: null, truePeak: 0, targetLufs: -14 });
    expect(plan.gain).toBe(1);
    expect(plan.limitedBy).toBe('none');
    expect(plan.achievedDbtp).toBe(Number.NEGATIVE_INFINITY);
  });

  it('attenuates a mix that is louder than the target', () => {
    const plan = planLoudnessExport({ integratedLufs: -8, truePeak: fromDb(-6), targetLufs: -18 });
    expect(plan.limitedBy).toBe('target');
    expect(toDb(plan.gain)).toBeCloseTo(-10, 10);
    expect(plan.achievedLufs).toBeCloseTo(-18, 10);
  });

  it('honours a ceiling other than the default', () => {
    const plan = planLoudnessExport({ integratedLufs: -20, truePeak: 1, targetLufs: -14, ceilingDbtp: 0 });
    expect(plan.achievedDbtp).toBeCloseTo(0, 10);
    expect(plan.achievedLufs).toBeCloseTo(-20, 10);
  });

  it('refuses nonsense rather than producing a silent gain', () => {
    expect(() => planLoudnessExport({ integratedLufs: -14, truePeak: Number.NaN })).toThrow(RangeError);
    expect(() => planLoudnessExport({ integratedLufs: -14, truePeak: -1 })).toThrow(RangeError);
    expect(() => planLoudnessExport({ integratedLufs: -14, truePeak: 1, ceilingDbtp: Number.NaN })).toThrow(RangeError);
    expect(() => planLoudnessExport({ integratedLufs: -14, truePeak: 1, targetLufs: Number.NaN })).toThrow(RangeError);
  });

  it('offers sane targets and a ceiling with headroom for a lossy encoder', () => {
    expect(LOUDNESS_TARGETS_LUFS).toContain(-14);
    for (const t of LOUDNESS_TARGETS_LUFS) expect(t).toBeLessThan(0);
    expect(DEFAULT_CEILING_DBTP).toBeLessThan(0);
  });

  it('never plans a gain that puts the peak over the ceiling', () => {
    for (const lufs of [-40, -24, -18, -14, -9, -4]) {
      for (const peakDb of [-20, -6, -1, 0, 3]) {
        for (const target of [...LOUDNESS_TARGETS_LUFS, null]) {
          const plan = planLoudnessExport({ integratedLufs: lufs, truePeak: fromDb(peakDb), targetLufs: target });
          expect(plan.achievedDbtp).toBeLessThanOrEqual(DEFAULT_CEILING_DBTP + 1e-9);
          expect(plan.gain).toBeGreaterThan(0);
          expect(Number.isFinite(plan.gain)).toBe(true);
        }
      }
    }
  });
});
