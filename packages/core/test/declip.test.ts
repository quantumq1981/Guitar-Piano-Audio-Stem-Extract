import { describe, expect, it } from 'vitest';
import { CLIP_RUN, MAX_OVERSHOOT, declipChannel, findClipRuns } from '../src/enhance/declip.ts';

const SR = 44100;

/** Deterministic pseudo-random (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tones(n: number, parts: ReadonlyArray<readonly [number, number]>): Float32Array {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (const [f, a] of parts) s += a * Math.sin((2 * Math.PI * f * i) / SR + f);
    x[i] = s;
  }
  return x;
}

/** Band-limited "music-like" noise: white noise through a 2-pole resonator bank. */
function colouredNoise(n: number, seed: number): Float32Array {
  const r = rng(seed);
  const x = new Float32Array(n);
  const poles: Array<[number, number]> = [[220, 0.999], [660, 0.998], [1500, 0.997]];
  const state = poles.map(() => [0, 0] as [number, number]);
  for (let i = 0; i < n; i++) {
    const w = r() * 2 - 1;
    let s = 0;
    poles.forEach(([f, rad], k) => {
      const st = state[k]!;
      const y = w * (1 - rad) + 2 * rad * Math.cos((2 * Math.PI * f) / SR) * st[0] - rad * rad * st[1];
      st[1] = st[0];
      st[0] = y;
      s += y;
    });
    x[i] = s;
  }
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  for (let i = 0; i < n; i++) x[i]! /= peak;
  return x;
}

function clip(x: Float32Array, level: number): Float32Array {
  return x.map((v) => Math.max(-level, Math.min(level, v)));
}

/** Error energy (dB) over the clipped samples only, relative to the clean signal's energy there. */
function errorDb(clean: Float32Array, test: Float32Array, mask: Uint8Array): number {
  let e = 0;
  let s = 0;
  for (let i = 0; i < clean.length; i++) {
    if (!mask[i]) continue;
    e += (clean[i]! - test[i]!) ** 2;
    s += clean[i]! ** 2;
  }
  return 10 * Math.log10(e / s);
}

function maskOf(clipped: Float32Array): Uint8Array {
  const m = new Uint8Array(clipped.length);
  for (const r of findClipRuns(clipped)) for (let i = r.start; i < r.start + r.length; i++) m[i] = 1;
  return m;
}

describe('findClipRuns', () => {
  it('finds plateaus per polarity, ignores short runs and quiet signals', () => {
    const x = new Float32Array(100);
    x.fill(0.9, 10, 15); // 5 at the positive max
    x.fill(0.9, 30, 32); // 2: too short
    x.fill(-0.7, 50, 54); // 4 at the negative min (lopsided)
    const runs = findClipRuns(x);
    expect(runs).toEqual([
      { start: 10, length: 5, sign: 1, level: expect.closeTo(0.9, 6) },
      { start: 50, length: 4, sign: -1, level: expect.closeTo(0.7, 6) },
    ]);
    expect(findClipRuns(new Float32Array(100).fill(0.3))).toEqual([]);
  });

  it('never counts non-finite samples', () => {
    const x = new Float32Array(20);
    x.fill(Number.NaN, 2, 8);
    x.fill(Number.POSITIVE_INFINITY, 10, 14);
    x.fill(0.8, 15, 19);
    expect(findClipRuns(x)).toEqual([{ start: 15, length: 4, sign: 1, level: expect.closeTo(0.8, 6) }]);
  });
});

describe('declipChannel (known-damage oracle)', () => {
  const cases: Array<[string, Float32Array, number]> = [
    ['three tones', tones(SR, [[220, 0.5], [331, 0.3], [497, 0.2]]), 0.55],
    ['coloured noise', colouredNoise(SR, 7), 0.5],
  ];
  for (const [name, clean, level] of cases) {
    it(`${name}: error over the clipped samples improves ≥ 10 dB; every other sample is untouched`, () => {
      const damaged = clip(clean, level);
      const mask = maskOf(damaged);
      const clippedCount = mask.reduce((a, b) => a + b, 0);
      expect(clippedCount).toBeGreaterThan(100);
      const before = errorDb(clean, damaged, mask);
      const fixed = Float32Array.from(damaged);
      const stats = declipChannel(fixed, SR, Math.round(0.002 * SR));
      const after = errorDb(clean, fixed, mask);
      expect(stats.repairedRuns).toBeGreaterThan(0);
      expect(before - after).toBeGreaterThanOrEqual(10);
      for (let i = 0; i < clean.length; i++) if (!mask[i]) expect(fixed[i]).toBe(damaged[i]);
      // Restored samples sit at or beyond the clip level, same sign, within the overshoot cap.
      for (let i = 0; i < clean.length; i++) {
        if (!mask[i]) continue;
        const sign = Math.sign(damaged[i]!);
        expect(sign * fixed[i]!).toBeGreaterThanOrEqual(level - 1e-6);
        expect(Math.abs(fixed[i]!)).toBeLessThanOrEqual(level * MAX_OVERSHOOT + 1e-6);
      }
    });
  }

  it('leaves runs longer than the limit as recorded and counts them', () => {
    const clean = tones(SR / 4, [[50, 1]]); // a 50 Hz sine clipped at 0.5 has ~6.7 ms plateaus
    const damaged = clip(clean, 0.5);
    const fixed = Float32Array.from(damaged);
    const stats = declipChannel(fixed, SR, Math.round(0.002 * SR));
    expect(stats.repairedRuns).toBe(0);
    expect(stats.skippedRuns).toBeGreaterThan(0);
    expect(Array.from(fixed)).toEqual(Array.from(damaged));
  });

  it('does nothing to an unclipped signal, and is deterministic', () => {
    const clean = colouredNoise(SR / 2, 3);
    const copy = Float32Array.from(clean);
    expect(declipChannel(copy, SR, 88)).toEqual({ repairedRuns: 0, skippedRuns: 0, maxRestoreDb: 0 });
    expect(Array.from(copy)).toEqual(Array.from(clean));
    const damaged = clip(clean, 0.6);
    const a = Float32Array.from(damaged);
    const b = Float32Array.from(damaged);
    declipChannel(a, SR, 88);
    declipChannel(b, SR, 88);
    expect(Array.from(a)).toEqual(Array.from(b));
  });

  it('stays finite around NaN samples and at the very start and end', () => {
    const clean = tones(SR / 4, [[300, 1]]);
    const damaged = clip(clean, 0.6);
    damaged.fill(0.6, 0, CLIP_RUN + 2); // a run touching the start
    damaged.fill(0.6, damaged.length - 6); // and the end
    damaged[1000] = Number.NaN;
    const fixed = Float32Array.from(damaged);
    declipChannel(fixed, SR, 88);
    for (let i = 0; i < fixed.length; i++) if (i !== 1000) expect(Number.isFinite(fixed[i]!)).toBe(true);
  });
});
