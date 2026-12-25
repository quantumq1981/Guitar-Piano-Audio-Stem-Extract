import { describe, expect, it } from 'vitest';
import { FFT, analyzeRecording, denoiseChannel, fromDb, sqrtHann } from '../src/index.ts';
import type { NoiseProfile } from '../src/index.ts';
import { rng } from './helpers.ts';

/** The first implementation, kept as the oracle: it held the padded input and the whole output as float64. */
function denoiseWithCopies(x: Float32Array, profile: NoiseProfile, reductionDb: number): void {
  const N = profile.fftSize;
  const hop = N / 4;
  const bins = N / 2 + 1;
  const n = x.length;
  const L = n + 2 * N;
  const padded = new Float64Array(L);
  for (let i = 0; i < n; i++) padded[N + i] = x[i]!;
  const out = new Float64Array(L);
  const fft = new FFT(N);
  const win = sqrtHann(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const g = new Float64Array(bins);
  const gs = new Float64Array(bins);
  const prev = new Float64Array(bins).fill(1);
  const floor = fromDb(-reductionDb);
  const noise = profile.power;
  const release = 0.5;
  for (let s = 0; s + N <= L; s += hop) {
    for (let i = 0; i < N; i++) {
      re[i] = padded[s + i]! * win[i]!;
      im[i] = 0;
    }
    fft.forward(re, im);
    for (let k = 0; k < bins; k++) {
      const p = re[k]! * re[k]! + im[k]! * im[k]!;
      const ratio = p > 0 ? noise[k]! / p : Infinity;
      const gp = 1 - 2 * ratio;
      g[k] = gp > 0 ? Math.sqrt(gp) : 0;
    }
    for (let k = 0; k < bins; k++) {
      const smoothed = ((g[k - 1] ?? g[k]!) + 2 * g[k]! + (g[k + 1] ?? g[k]!)) / 4;
      const target = Math.max(floor, smoothed);
      const v = target >= prev[k]! ? target : prev[k]! * release + target * (1 - release);
      gs[k] = v;
      prev[k] = v;
    }
    for (let k = 0; k < bins; k++) {
      const v = gs[k]!;
      re[k]! *= v;
      im[k]! *= v;
      if (k > 0 && k < N / 2) {
        re[N - k]! *= v;
        im[N - k]! *= v;
      }
    }
    fft.inverse(re, im);
    for (let i = 0; i < N; i++) out[s + i]! += re[i]! * win[i]!;
  }
  // √Hann × √Hann = Hann; periodic Hann at hop N/4 sums to exactly 2.
  for (let i = 0; i < n; i++) x[i] = out[N + i]! / 2;
}

const SR = 44100;
/** Bursts of a tone over steady noise, so the noise can be measured in the gaps. */
function take(n: number): Float32Array {
  const r = rng(77);
  return Float32Array.from({ length: n }, (_, i) => 0.01 * (r() * 2 - 1) + (Math.floor(i / SR) % 2 === 0 ? 0.3 * Math.sin((2 * Math.PI * 220 * i) / SR) : 0));
}

describe('denoiseChannel in place', () => {
  const long = take(6 * SR);
  const profile = analyzeRecording({ channels: [long], sampleRate: SR }).noiseProfile!;

  // Lengths around the frame grid (window 2048, hop 512), where an overlap-add's edges go wrong.
  it.each([1, 511, 512, 513, 2047, 2048, 2049, 10_000, 6 * SR])('writes exactly what the copying version wrote, %d samples', (n) => {
    const a = long.slice(0, n);
    const b = long.slice(0, n);
    denoiseChannel(a, profile, 9);
    denoiseWithCopies(b, profile, 9);
    expect(a).toEqual(b);
  });

  it('does something', () => {
    const a = long.slice();
    denoiseChannel(a, profile, 9);
    expect(a).not.toEqual(long);
  });
});
