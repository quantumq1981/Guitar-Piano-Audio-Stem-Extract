import { describe, expect, it, vi } from 'vitest';
import type { FrameSource, MixTrack } from '../src/index.ts';
import { memorySource, mixdown } from '../src/index.ts';
import { maxAbsDiff, noise } from './helpers.ts';

const RATE = 44_100;

function stereo(left: Float32Array, right: Float32Array = left, rate = RATE): FrameSource {
  return memorySource([left, right], rate);
}

/** Collects the whole mix into one pair of planar arrays, copying each block. */
async function collect(tracks: readonly MixTrack[], opts?: Parameters<typeof mixdown>[2]) {
  const planes: Float32Array[][] = [];
  const result = await mixdown(
    tracks,
    (planar, start) => {
      planes.push([
        Float32Array.from(planar[0]!),
        Float32Array.from(planar[1] ?? planar[0]!),
      ]);
      expect(start).toBe(planes.slice(0, -1).reduce((n, p) => n + p[0]!.length, 0)); // blocks arrive in order
    },
    opts,
  );
  const join = (c: number): Float32Array => {
    const out = new Float32Array(result.frames);
    let o = 0;
    for (const p of planes) {
      out.set(p[c]!, o);
      o += p[c]!.length;
    }
    return out;
  };
  return { result, left: join(0), right: join(1) };
}

describe('mixdown', () => {
  it('sums stems at unity back into the mixture, bit for bit', async () => {
    // The identity the no-normalisation rule exists to protect.
    const a = noise(5_000, 1, 0.2);
    const b = noise(5_000, 2, 0.2);
    const c = noise(5_000, 3, 0.2);
    const mix = new Float32Array(5_000);
    for (let i = 0; i < mix.length; i++) mix[i] = a[i]! + b[i]! + c[i]!;

    const { result, left } = await collect([
      { source: stereo(a), gain: 1 },
      { source: stereo(b), gain: 1 },
      { source: stereo(c), gain: 1 },
    ], { blockFrames: 777 });

    expect(result.frames).toBe(5_000);
    expect(maxAbsDiff(left, mix)).toBeLessThan(1e-7);
  });

  it('applies per-stem gain', async () => {
    const a = new Float32Array([1, 1, 1, 1]);
    const b = new Float32Array([1, 1, 1, 1]);
    const { left } = await collect([
      { source: stereo(a), gain: 0.25 },
      { source: stereo(b), gain: 0.5 },
    ]);
    for (const v of left) expect(v).toBeCloseTo(0.75, 6);
  });

  it('keeps channels independent', async () => {
    const { left, right } = await collect([
      { source: stereo(new Float32Array([0.5, 0.5]), new Float32Array([-0.5, -0.5])), gain: 1 },
    ]);
    expect(left[0]).toBeCloseTo(0.5, 6);
    expect(right[0]).toBeCloseTo(-0.5, 6);
  });

  it('never reads a source whose gain is 0 — a muted stem costs no I/O', async () => {
    const read = vi.fn();
    const silent: FrameSource = { totalFrames: 4_000, sampleRate: RATE, read };
    const { result } = await collect([
      { source: stereo(noise(4_000, 4)), gain: 1 },
      { source: silent, gain: 0 },
    ]);
    expect(read).not.toHaveBeenCalled();
    expect(result.frames).toBe(4_000); // but it still counts towards the length
  });

  it('reports the peak without altering samples', async () => {
    const hot = new Float32Array([0.8, -0.9, 0.3]);
    const { result, left } = await collect([{ source: stereo(hot), gain: 2 }]);
    expect(result.peak).toBeCloseTo(1.8, 6);
    expect(left[1]).toBeCloseTo(-1.8, 6); // not clamped, not normalised
  });

  it('pads a short stem with silence instead of failing', async () => {
    const long = new Float32Array([1, 1, 1, 1, 1]);
    const short = new Float32Array([1, 1]);
    const { result, left } = await collect([
      { source: stereo(long), gain: 1 },
      { source: stereo(short), gain: 1 },
    ]);
    expect(result.frames).toBe(5);
    expect([...left].map((v) => Math.round(v))).toEqual([2, 2, 1, 1, 1]);
  });

  it('gives the same samples whatever the block size', async () => {
    const tracks = (): MixTrack[] => [
      { source: stereo(noise(3_333, 11)), gain: 0.8 },
      { source: stereo(noise(3_333, 12)), gain: 0.4 },
    ];
    const big = await collect(tracks(), { blockFrames: 1 << 15 });
    const small = await collect(tracks(), { blockFrames: 97 });
    expect(maxAbsDiff(big.left, small.left)).toBe(0);
    expect(big.result.peak).toBe(small.result.peak);
  });

  it('awaits an async sink before mixing the next block', async () => {
    const order: string[] = [];
    await mixdown(
      [{ source: stereo(noise(300, 5)), gain: 1 }],
      async (_planar, start) => {
        order.push(`enter ${start}`);
        await Promise.resolve();
        order.push(`leave ${start}`);
      },
      { blockFrames: 100 },
    );
    expect(order).toEqual(['enter 0', 'leave 0', 'enter 100', 'leave 100', 'enter 200', 'leave 200']);
  });

  it('treats a non-finite input sample as 0 and says so', async () => {
    const bad = new Float32Array([0.5, Number.NaN, Number.POSITIVE_INFINITY, 0.5]);
    const { result, left } = await collect([{ source: stereo(bad), gain: 1 }]);
    expect(result.hadNonFiniteInput).toBe(true);
    expect([...left].every(Number.isFinite)).toBe(true);
    expect(left[1]).toBe(0);
  });

  it('does not call the sink for an empty mix', async () => {
    const sink = vi.fn();
    const result = await mixdown([{ source: stereo(new Float32Array(0)), gain: 1 }], sink);
    expect(sink).not.toHaveBeenCalled();
    expect(result).toMatchObject({ frames: 0, peak: 0 });
  });

  it('rejects no tracks, a non-finite gain, mismatched rates and bad options', async () => {
    const ok = stereo(new Float32Array([0.1]));
    await expect(mixdown([], () => {})).rejects.toThrow(RangeError);
    await expect(mixdown([{ source: ok, gain: Number.NaN }], () => {})).rejects.toThrow(RangeError);
    await expect(
      mixdown([{ source: ok, gain: 1 }, { source: stereo(new Float32Array([0.1]), undefined, 48_000), gain: 1 }], () => {}),
    ).rejects.toThrow(/sample rate/);
    await expect(mixdown([{ source: ok, gain: 1 }], () => {}, { channels: 0 })).rejects.toThrow(RangeError);
    await expect(mixdown([{ source: ok, gain: 1 }], () => {}, { blockFrames: 0 })).rejects.toThrow(RangeError);
  });
});
