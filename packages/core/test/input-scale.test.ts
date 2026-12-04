import { describe, expect, it } from 'vitest';
import type { FinalizedBlock, ModelIO, SegmentRunner, StemName } from '../src/index.ts';
import { inputScalingFor, memorySource, scaleInPlace, segmentScale, segmentStd, separate } from '../src/index.ts';
import { HTDEMUCS_6S_STAGE4 } from '../src/models/registry.ts';
import { noise } from './helpers.ts';

const STEMS: StemName[] = ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'];
const N = 2048;
const base = { inputName: 'mix', outputName: 'stems', segmentFrames: N, sampleRate: 44100, channels: 2, stems: STEMS } as const;
const ioPlain: ModelIO = { ...base };
const ioScaled: ModelIO = { ...base, inputScaling: 'unit-std' };

const GAINS = [0.1, 0.2, 0.3, 0.15, 0.15, 0.1];
const EPSILON = 1e-5;

/**
 * A fake model that reproduces the real graph's mechanism rather than standing in for
 * it: it normalises what it is given by (x − mean)/(std + ε), splits, and multiplies
 * the scale back on. With ε = 0 the scalar cancels exactly; with ε > 0 the result
 * depends on the level it was fed at, which is the whole point of this change.
 *
 * `seen` records the standard deviation the model was actually handed, which is what
 * the scaling is supposed to control.
 */
function epsilonRunner(io: ModelIO, epsilon = EPSILON): SegmentRunner & { seen: number[] } {
  return {
    io,
    seen: [] as number[],
    async run(input: Float32Array) {
      const std = segmentStd(input);
      this.seen.push(std);
      let sum = 0;
      for (const v of input) sum += v;
      const mean = sum / input.length;
      const out = new Float32Array(STEMS.length * 2 * N);
      for (let s = 0; s < STEMS.length; s++) {
        for (let c = 0; c < 2; c++) {
          for (let k = 0; k < N; k++) {
            const x = (input[c * N + k]! - mean) / (std + epsilon);
            out[(s * 2 + c) * N + k] = (x * std + mean) * GAINS[s]!;
          }
        }
      }
      return out;
    },
  };
}

function collect() {
  const blocks: FinalizedBlock[] = [];
  return { blocks, sink: { write: (b: FinalizedBlock) => void blocks.push(b) } };
}

async function runAll(io: ModelIO, left: Float32Array, right: Float32Array, epsilon = EPSILON) {
  const runner = epsilonRunner(io, epsilon);
  const { blocks, sink } = collect();
  await separate(memorySource([left, right], 44100), runner, sink);
  const frames = blocks.reduce((a, b) => a + b.frames, 0);
  const out = Array.from({ length: STEMS.length }, () => new Float32Array(frames));
  let at = 0;
  for (const b of blocks) {
    for (let s = 0; s < STEMS.length; s++) out[s]!.set(b.planes[s]![0]!.subarray(0, b.frames), at);
    at += b.frames;
  }
  return { out, runner };
}

function relativeError(a: Float32Array, b: Float32Array): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i]! - b[i]!;
    num += d * d;
    den += a[i]! * a[i]!;
  }
  return Math.sqrt(num / Math.max(den, 1e-300));
}

describe('segmentStd', () => {
  it('matches the unbiased estimator worked out independently', () => {
    const x = noise(1000, 7, 0.4);
    let sum = 0;
    for (const v of x) sum += v;
    const mean = sum / x.length;
    let sq = 0;
    for (const v of x) sq += (v - mean) * (v - mean);
    expect(segmentStd(x)).toBeCloseTo(Math.sqrt(sq / (x.length - 1)), 12);
  });

  it('is the unbiased estimator, not the population one', () => {
    // n−1, as torch.std and the graph both use. With n=2 the two differ by sqrt(2).
    const x = Float32Array.from([-1, 1]);
    expect(segmentStd(x)).toBeCloseTo(Math.SQRT2, 12);
  });

  it('counts the zero padding of a short final chunk', () => {
    // The graph normalises over the whole padded segment, so this must too, or the
    // gain would not put the graph's internal std on 1.
    const padded = new Float32Array(1000);
    padded.set(noise(500, 3, 0.4), 0);
    expect(segmentStd(padded)).toBeLessThan(segmentStd(noise(500, 3, 0.4)));
  });

  it('is zero for silence and for a buffer too short to have one', () => {
    expect(segmentStd(new Float32Array(512))).toBe(0);
    expect(segmentStd(new Float32Array(1))).toBe(0);
    expect(segmentStd(new Float32Array(0))).toBe(0);
  });
});

describe('segmentScale', () => {
  it('produces a gain that lands the segment on unit standard deviation', () => {
    const x = noise(4096, 11, 0.3);
    const scale = segmentScale(x);
    const scaled = Float32Array.from(x);
    scaleInPlace(scaled, scale.gain);
    expect(segmentStd(scaled)).toBeCloseTo(1, 5);
    expect(scale.gain * scale.inverse).toBeCloseTo(1, 12);
  });

  it('leaves silence exactly alone instead of dividing by zero', () => {
    const s = segmentScale(new Float32Array(2048));
    expect(s.gain).toBe(1);
    expect(s.inverse).toBe(1);
  });

  it('leaves a non-finite segment alone rather than turning one NaN into all NaN', () => {
    const x = noise(2048, 5, 0.3);
    x[100] = Number.NaN;
    const s = segmentScale(x);
    expect(s.gain).toBe(1);
    expect(s.inverse).toBe(1);
  });

  it('leaves a denormal-level segment alone', () => {
    const x = new Float32Array(2048);
    for (let i = 0; i < x.length; i++) x[i] = i % 2 === 0 ? 1e-20 : -1e-20;
    expect(segmentScale(x).gain).toBe(1);
  });

  it('scales very quiet real audio, which is the case this exists for', () => {
    const x = noise(4096, 13, 1e-5);
    const s = segmentScale(x);
    expect(s.gain).toBeGreaterThan(1000);
    const scaled = Float32Array.from(x);
    scaleInPlace(scaled, s.gain);
    expect(segmentStd(scaled)).toBeCloseTo(1, 4);
  });
});

describe('scaleInPlace', () => {
  it('touches nothing at all at unity', () => {
    const x = Float32Array.from([0.1, -0.2, 0.3]);
    const before = Float32Array.from(x);
    scaleInPlace(x, 1);
    expect(x).toEqual(before);
  });

  it('multiplies every sample otherwise', () => {
    const x = Float32Array.from([1, -2, 3]);
    scaleInPlace(x, 0.5);
    expect(Array.from(x)).toEqual([0.5, -1, 1.5]);
  });
});

describe('the registry decides, not the engine', () => {
  it('defaults to leaving the input alone', () => {
    // An artifact added without reading its graph must behave as this pipeline
    // always has, not be silently fed a rescaled signal.
    expect(inputScalingFor(ioPlain)).toBe('none');
  });

  it('opts the shipped artifact in', () => {
    expect(inputScalingFor(HTDEMUCS_6S_STAGE4.io!)).toBe('unit-std');
  });
});

describe('separate() with unit-std scaling', () => {
  const left = noise(6000, 21, 0.3);
  const right = noise(6000, 22, 0.3);

  it('hands the model a segment at unit standard deviation', async () => {
    const { runner } = await runAll(ioScaled, left, right);
    expect(runner.seen.length).toBeGreaterThan(0);
    for (const std of runner.seen) expect(std).toBeCloseTo(1, 4);
  });

  it('leaves the model fed at the raw level when the artifact does not opt in', async () => {
    const { runner } = await runAll(ioPlain, left, right);
    for (const std of runner.seen) expect(std).toBeLessThan(0.5);
  });

  it('undoes the gain exactly, so a model with no epsilon is unaffected', async () => {
    // With ε = 0 the scalar cancels algebraically. Anything worse than float32 noise
    // here means the inverse is not the inverse.
    const plain = await runAll(ioPlain, left, right, 0);
    const scaled = await runAll(ioScaled, left, right, 0);
    for (let s = 0; s < STEMS.length; s++) {
      expect(relativeError(plain.out[s]!, scaled.out[s]!)).toBeLessThan(1e-6);
    }
  });

  it('makes the result independent of the level it was handed', async () => {
    // The property the change buys. Separating a quiet copy of a song and scaling the
    // stems up must give the same answer as separating the song — which is false
    // today, because epsilon sits at a fixed distance from zero.
    const k = 1e-3;
    const quietL = Float32Array.from(left, (v) => v * k);
    const quietR = Float32Array.from(right, (v) => v * k);

    const loud = await runAll(ioScaled, left, right);
    const quiet = await runAll(ioScaled, quietL, quietR);
    for (let s = 0; s < STEMS.length; s++) {
      const lifted = Float32Array.from(quiet.out[s]!, (v) => v / k);
      expect(relativeError(loud.out[s]!, lifted)).toBeLessThan(1e-5);
    }
  });

  it('is NOT level-independent without it, which is the defect being fixed', async () => {
    const k = 1e-3;
    const quietL = Float32Array.from(left, (v) => v * k);
    const quietR = Float32Array.from(right, (v) => v * k);

    const loud = await runAll(ioPlain, left, right);
    const quiet = await runAll(ioPlain, quietL, quietR);
    // ε/σ at the quiet level is about 1e-5 / (0.3 × 1e-3) ≈ 3%, and that is the size
    // of the discrepancy. If this assertion ever starts failing, the fake runner has
    // stopped modelling the real graph and the test above means nothing.
    const errors = STEMS.map((_, s) => relativeError(loud.out[s]!, Float32Array.from(quiet.out[s]!, (v) => v / k)));
    for (const e of errors) expect(e).toBeGreaterThan(0.01);
  });

  it('keeps the stems summing to the mixture', async () => {
    const { out } = await runAll(ioScaled, left, right);
    const sum = new Float32Array(out[0]!.length);
    for (const stem of out) for (let i = 0; i < sum.length; i++) sum[i]! += stem[i]!;
    // The gains sum to 1, so the stems must reconstruct the input. A scalar applied
    // to every stem alike cannot break this; a per-stem one would.
    expect(relativeError(left.subarray(0, sum.length), sum)).toBeLessThan(1e-4);
  });
});
