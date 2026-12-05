/**
 * The tempo/key path against the REAL vendored WASM, headlessly: a plain
 * ArrayBuffer ring stands in for the shared one (single thread), so what is
 * tested here is exactly the code the worklet runs.
 */
import { describe, expect, it } from 'vitest';
import { MixRing, STRETCH_PARAMS_BYTES, StretchParams, mixRingLayout, stretchBusOf } from '@stemsplit/core';
import createSignalsmithModule from '../src/audio/vendor/signalsmith-stretch.js';
import { StretchEngine } from '../src/audio/stretch-engine.ts';
import { StretchedMix } from '../src/audio/stretched-mix.ts';

const SR = 44_100;
const Q = 128;

/** Frequency of the strongest component between lo and hi Hz, by a fine DFT scan. */
function dominantHz(x: Float32Array, lo: number, hi: number): number {
  let best = 0;
  let bestHz = 0;
  for (let hz = lo; hz <= hi; hz += 0.5) {
    let re = 0;
    let im = 0;
    const w = (2 * Math.PI * hz) / SR;
    for (let n = 0; n < x.length; n++) {
      const h = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (x.length - 1));
      re += x[n]! * h * Math.cos(w * n);
      im += x[n]! * h * Math.sin(w * n);
    }
    const p = re * re + im * im;
    if (p > best) {
      best = p;
      bestHz = hz;
    }
  }
  return bestHz;
}

async function engines(): Promise<StretchEngine[]> {
  const ms = await Promise.all([createSignalsmithModule(), createSignalsmithModule()]);
  return ms.map((m) => new StretchEngine(m, 2, SR));
}

/** Two stems: `piano` (tonal) a 440 Hz sine, `drums` a 220 Hz sine, each optionally with a click at `clickAt`. */
function setup(seconds: number, opts: { clickAt?: number } = {}) {
  const frames = Math.round(seconds * SR);
  const stemsNames = ['piano', 'drums'] as const;
  const freqs = [440, 220];
  const sources = freqs.map((f) => {
    const x = new Float32Array(frames);
    for (let n = 0; n < frames; n++) x[n] = 0.25 * Math.sin((2 * Math.PI * f * n) / SR);
    if (opts.clickAt !== undefined) for (let k = 0; k < 32; k++) x[opts.clickAt + k] = 1;
    return x;
  });
  const layout = mixRingLayout(2, 2, frames + 1);
  const ring = new MixRing(new ArrayBuffer(layout.totalBytes), layout);
  ring.gains.fill(1);
  ring.totalFrames = frames;
  ring.reset();
  ring.write(sources.map((x) => [x, x]), frames);
  const params = new StretchParams(new ArrayBuffer(STRETCH_PARAMS_BYTES));
  return { ring, params, sources, frames, buses: stemsNames.map((s) => stretchBusOf(s)) };
}

async function renderWith(rate: number, semitones: number, seconds: number, outSeconds: number, opts: { clickAt?: number; solo?: 0 | 1 } = {}) {
  const { ring, params, frames, buses } = setup(seconds, opts);
  if (opts.solo !== undefined) ring.gains.set(opts.solo === 0 ? [1, 0] : [0, 1]);
  params.set({ rate, semitones });
  const mix = new StretchedMix({
    ring,
    params,
    engines: await engines(),
    buses,
    channels: 2,
    maxQuantum: Q,
    gainStep: 1,
    initialGains: ring.gains,
  });
  mix.startEpoch();
  const outFrames = Math.round(outSeconds * SR);
  const left = new Float32Array(outFrames);
  const out = [new Float32Array(Q), new Float32Array(Q)];
  const heard: number[] = [];
  for (let at = 0; at + Q <= outFrames; at += Q) {
    heard.push(mix.render(out, Q, frames));
    left.set(out[0]!, at);
  }
  return { left, heard, ring, mix };
}

describe('StretchedMix (real Signalsmith WASM)', () => {
  it('transposes the tonal bus and leaves the drums bus alone', async () => {
    const tonal = await renderWith(1, 3, 2, 1.5, { solo: 0 });
    const drums = await renderWith(1, 3, 2, 1.5, { solo: 1 });
    const seg = (x: Float32Array) => x.subarray(SR * 0.5, SR * 0.5 + 16_384);
    const up = 440 * 2 ** (3 / 12); // 523.25 Hz
    expect(Math.abs(dominantHz(seg(tonal.left), 400, 600) - up)).toBeLessThan(3);
    expect(Math.abs(dominantHz(seg(drums.left), 150, 300) - 220)).toBeLessThan(2);
  }, 60_000);

  it('consumes input at the asked rate, with the pitch unchanged', async () => {
    const r = await renderWith(0.75, 0, 4, 2, { solo: 0 });
    const outQuanta = Math.floor((2 * SR) / Q);
    // Prerun plus every rendered quantum, each 0.75 × 128 input frames.
    expect(Math.abs(r.ring.framesRead - Math.ceil(r.mix.latencyFrames) - 0.75 * Q * outQuanta)).toBeLessThan(Q);
    expect(Math.abs(dominantHz(r.left.subarray(SR, SR + 16_384), 400, 480) - 440)).toBeLessThan(2);
  }, 60_000);

  it('plays the epoch start immediately after the prerun, and the reported playhead matches what is heard', async () => {
    for (const rate of [0.5, 1.25]) {
      const clickAt = Math.round(0.4 * SR);
      const r = await renderWith(rate, 0, 2, 1.2, { clickAt, solo: 1 });
      // Where the click lands in the output, and the playhead reported there.
      let peak = 0;
      let at = 0;
      for (let n = 0; n < r.left.length; n++) {
        if (Math.abs(r.left[n]!) > peak) {
          peak = Math.abs(r.left[n]!);
          at = n;
        }
      }
      const expectedOut = clickAt / rate;
      // Within 25 ms of where an ideal stretcher would put it.
      expect(Math.abs(at - expectedOut)).toBeLessThan(0.025 * SR);
      const reported = r.heard[Math.floor(at / Q)]!;
      expect(Math.abs(reported - clickAt)).toBeLessThan(0.025 * SR);
      // The first quantum is already playing the start: the playhead begins near 0, not a latency behind.
      expect(r.heard[0]!).toBeLessThan(rate * Q * 2);
    }
  }, 60_000);

  it('keeps the drums bus and the tonal bus aligned under transposition', async () => {
    const clickAt = Math.round(0.5 * SR);
    const a = await renderWith(0.8, 5, 1.5, 1.2, { clickAt, solo: 0 });
    const b = await renderWith(0.8, 5, 1.5, 1.2, { clickAt, solo: 1 });
    const argmax = (x: Float32Array) => x.reduce((best, v, i) => (Math.abs(v) > Math.abs(x[best]!) ? i : best), 0);
    expect(Math.abs(argmax(a.left) - argmax(b.left))).toBeLessThan(0.005 * SR);
  }, 60_000);

  it('drains its tail past the end of the epoch without counting underrun', async () => {
    const r = await renderWith(1.5, 0, 0.5, 1.0);
    expect(r.ring.underrunFrames).toBe(0);
    expect(r.heard.at(-1)!).toBeGreaterThanOrEqual(Math.round(0.5 * SR));
  }, 60_000);

  it('does not count a storage underrun as song progress (Codex, PR #38)', async () => {
    const frames = SR;
    const layout = mixRingLayout(2, 2, frames + 1);
    const ring = new MixRing(new ArrayBuffer(layout.totalBytes), layout);
    ring.gains.fill(1);
    ring.totalFrames = frames;
    ring.reset();
    // Storage stalls after the first 10 000 frames of a 44 100-frame epoch.
    const supplied = 10_000;
    const x = new Float32Array(supplied).map((_, n) => 0.25 * Math.sin((2 * Math.PI * 440 * n) / SR));
    ring.write([[x, x], [x, x]], supplied);
    const params = new StretchParams(new ArrayBuffer(STRETCH_PARAMS_BYTES));
    params.set({ rate: 0.75, semitones: 0 });
    const mix = new StretchedMix({ ring, params, engines: await engines(), buses: [stretchBusOf('piano'), stretchBusOf('drums')], channels: 2, maxQuantum: Q, gainStep: 1, initialGains: ring.gains });
    mix.startEpoch();
    const out = [new Float32Array(Q), new Float32Array(Q)];
    let heard = 0;
    for (let i = 0; i < 500; i++) heard = mix.render(out, Q, frames);
    expect(ring.framesRead).toBe(supplied);
    expect(ring.underrunFrames).toBeGreaterThan(0);
    expect(heard).toBeLessThanOrEqual(supplied);
  }, 60_000);
});

