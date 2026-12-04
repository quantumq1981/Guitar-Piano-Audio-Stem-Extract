import { describe, expect, it } from 'vitest';
import type { FrameSource, PeakEnvelope } from '../src/index.ts';
import { memorySource, peakEnvelope, scaleEnvelopes } from '../src/index.ts';
import { noise } from './helpers.ts';

/** Counts how many frames a source was asked for, to prove the pass is bounded and complete. */
function countingSource(inner: FrameSource): FrameSource & { reads: number; framesRead: number; maxRequest: number } {
  const spy = {
    totalFrames: inner.totalFrames,
    sampleRate: inner.sampleRate,
    reads: 0,
    framesRead: 0,
    maxRequest: 0,
    read(start: number, frames: number, out: readonly Float32Array[]) {
      spy.reads++;
      spy.framesRead += frames;
      spy.maxRequest = Math.max(spy.maxRequest, frames);
      return inner.read(start, frames, out);
    },
  };
  return spy;
}

/** A source whose read resolves asynchronously, like an OPFS file handle. */
function asyncSource(channels: readonly Float32Array[], sampleRate = 44_100): FrameSource {
  const inner = memorySource(channels, sampleRate);
  return {
    totalFrames: inner.totalFrames,
    sampleRate,
    async read(start, frames, out) {
      await Promise.resolve();
      inner.read(start, frames, out);
    },
  };
}

const ramp = (frames: number): Float32Array => Float32Array.from({ length: frames }, (_, i) => i / frames);

describe('peakEnvelope', () => {
  it('covers every frame exactly once — the last frames are not dropped', async () => {
    // 1000 frames into 7 bins: 1000/7 is not an integer, the case integer division loses.
    const frames = 1000;
    const left = new Float32Array(frames);
    left[frames - 1] = 0.9; // only the very last frame is loud
    const env = await peakEnvelope(memorySource([left, left], 44_100), 7, { maxFramesPerRead: 64 });

    expect(env.frames).toBe(frames);
    expect(env.peak).toBeCloseTo(0.9, 6);
    expect(env.bins[6]).toBeCloseTo(0.9, 6); // the loud frame reached the final bin
    for (let i = 0; i < 6; i++) expect(env.bins[i]).toBe(0);
  });

  it('reads every frame once and never more than maxFramesPerRead at a time', async () => {
    const frames = 5_000;
    const spy = countingSource(memorySource([noise(frames, 1), noise(frames, 2)], 44_100));
    await peakEnvelope(spy, 13, { maxFramesPerRead: 128 });

    expect(spy.framesRead).toBe(frames); // complete, and no frame read twice
    expect(spy.maxRequest).toBeLessThanOrEqual(128); // bounded memory
  });

  it('takes the peak across channels, not just the first', async () => {
    const left = new Float32Array([0.1, 0.1, 0.1, 0.1]);
    const right = new Float32Array([0.1, 0.8, 0.1, 0.1]);
    const env = await peakEnvelope(memorySource([left, right], 44_100), 2);
    expect(env.bins[0]).toBeCloseTo(0.8, 6);
    expect(env.bins[1]).toBeCloseTo(0.1, 6);
  });

  it('is magnitude, so a negative trough is as tall as a positive crest', async () => {
    const mono = new Float32Array([-0.7, 0.2]);
    const env = await peakEnvelope(memorySource([mono, mono], 44_100), 2);
    expect(env.bins[0]).toBeCloseTo(0.7, 6);
  });

  it('matches a direct maximum over the same bin boundaries', async () => {
    const frames = 4_096;
    const bins = 97;
    const data = noise(frames, 7);
    const env = await peakEnvelope(memorySource([data, data], 44_100), bins, { maxFramesPerRead: 100 });

    for (let i = 0; i < bins; i++) {
      const start = Math.floor((i * frames) / bins);
      const end = Math.floor(((i + 1) * frames) / bins);
      let want = 0;
      for (let k = start; k < end; k++) want = Math.max(want, Math.abs(data[k]!));
      expect(env.bins[i]).toBeCloseTo(want, 6);
    }
  });

  it('awaits an async source', async () => {
    const mono = ramp(512);
    const env = await peakEnvelope(asyncSource([mono, mono]), 4);
    expect(env.peak).toBeGreaterThan(0.9);
    expect(env.bins[3]!).toBeGreaterThan(env.bins[0]!);
  });

  it('returns zeros for an empty source', async () => {
    const env = await peakEnvelope(memorySource([new Float32Array(0), new Float32Array(0)], 44_100), 5);
    expect(env.frames).toBe(0);
    expect(env.peak).toBe(0);
    expect([...env.bins]).toEqual([0, 0, 0, 0, 0]);
  });

  it('leaves surplus bins at zero when there are more bins than frames', async () => {
    const mono = new Float32Array([0.5, 0.5, 0.5]);
    const env = await peakEnvelope(memorySource([mono, mono], 44_100), 10);
    expect(env.bins.length).toBe(10);
    expect(env.peak).toBeCloseTo(0.5, 6);
    expect([...env.bins].filter((v) => v === 0).length).toBe(7); // 3 frames → 3 non-empty bins
  });

  it('ignores NaN and Infinity instead of propagating them', async () => {
    const mono = new Float32Array([0.25, Number.NaN, Number.POSITIVE_INFINITY, -0.4]);
    const env = await peakEnvelope(memorySource([mono, mono], 44_100), 1);
    expect(env.peak).toBeCloseTo(0.4, 6);
    expect(Number.isFinite(env.bins[0]!)).toBe(true);
  });

  it('rejects a bad bin count, channel count or read size', async () => {
    const src = memorySource([new Float32Array(10)], 44_100);
    await expect(peakEnvelope(src, 0)).rejects.toThrow(RangeError);
    await expect(peakEnvelope(src, 2.5)).rejects.toThrow(RangeError);
    await expect(peakEnvelope(src, 4, { channels: 0 })).rejects.toThrow(RangeError);
    await expect(peakEnvelope(src, 4, { maxFramesPerRead: 0 })).rejects.toThrow(RangeError);
  });
});

describe('scaleEnvelopes', () => {
  const env = (peak: number, bins: number[]): PeakEnvelope => ({ bins: Float32Array.from(bins), peak, frames: bins.length });

  it('uses one shared scale, so a quiet stem stays visibly quiet', () => {
    // The bug to avoid: per-stem normalisation would make both reach 1.
    const scaled = scaleEnvelopes({ drums: env(0.9, [0.9, 0.45]), piano: env(0.02, [0.02, 0.01]) });
    expect(scaled.drums[0]).toBeCloseTo(1, 6);
    expect(scaled.piano[0]).toBeCloseTo(0.02 / 0.9, 6);
    expect(scaled.piano[0]!).toBeLessThan(0.05);
  });

  it('scales against an explicit reference peak, such as the mixture', () => {
    const scaled = scaleEnvelopes({ vocals: env(0.5, [0.5, 0.25]) }, 1);
    expect(scaled.vocals[0]).toBeCloseTo(0.5, 6);
    expect(scaled.vocals[1]).toBeCloseTo(0.25, 6);
  });

  it('clamps to 1 when a stem exceeds the reference', () => {
    const scaled = scaleEnvelopes({ bass: env(1.5, [1.5]) }, 1);
    expect(scaled.bass[0]).toBe(1);
  });

  it('yields zeros rather than NaN for silence', () => {
    const scaled = scaleEnvelopes({ a: env(0, [0, 0]) });
    expect([...scaled.a]).toEqual([0, 0]);
  });

  it('does not mutate its input', () => {
    const source = env(0.5, [0.5, 0.25]);
    scaleEnvelopes({ a: source }, 1);
    expect([...source.bins]).toEqual([0.5, 0.25]);
  });

  it('rejects a negative or non-finite reference peak', () => {
    expect(() => scaleEnvelopes({ a: env(1, [1]) }, -1)).toThrow(RangeError);
    expect(() => scaleEnvelopes({ a: env(1, [1]) }, Number.NaN)).toThrow(RangeError);
  });
});
